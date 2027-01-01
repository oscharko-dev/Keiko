// What removing a repository from Keiko ends beyond its rows: the Keiko-owned workspaces it was
// bound to and the retained runtime sessions of its Coding tasks. Everything here runs once the
// registration is gone, is best effort, and counts what it left, so a removal never fails over a
// leftover and never hides one. Nothing here touches the person's own repository files: a managed
// task worktree is removed only through the governed cleanup service, which refuses a worktree that
// holds changes, and a local checkout or folder is never a worktree to remove.

import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";
import { isCleanupEligibleLifecycleState } from "@oscharko-dev/keiko-contracts/runtime/task-workspace";

import { githubIssueReaderRepositoryId } from "./coding-context/githubIssueReaderAuthorization.js";
import type { UiHandlerDeps } from "./deps.js";
import { isSameDirectory, presentRepositoryId } from "./task-workspace/canonical-root.js";
import { deriveRepositoryId } from "./task-workspace/naming.js";
import { parseWorkspaceManifestRecord, WorkspaceManifestError } from "./workspace-manifests.js";

/** Where a cleanup step failed; each is reported once, body-free, and never fails the removal. */
export type RemovalCleanupSource =
  | "attachment-purge"
  | "binding-detach"
  | "binding-read"
  | "workspace-cleanup"
  | "session-prune"
  | "open-revert-prune";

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

/** The canonical root the registration recorded, or undefined when it has no readable manifest. */
function registeredCanonicalRoot(
  deps: Pick<UiHandlerDeps, "store">,
  projectPath: string,
): string | undefined {
  const row = deps.store.findWorkspaceManifestRecordByProject(projectPath);
  if (row === undefined) return undefined;
  try {
    const index = row.rootProjects.findIndex((root) => root.projectPath === projectPath);
    return parseWorkspaceManifestRecord(row).roots[index]?.canonicalRoot;
  } catch (error) {
    // An unreadable manifest names no root; the spelling's own resolution is the fallback.
    if (error instanceof WorkspaceManifestError) return undefined;
    throw error;
  }
}

/**
 * The repository a removal ends, read while it is still registered: which repository roots are its
 * own and which GitHub reading grants it holds.
 *
 * Normally every spelling of the same directory is its own (a symlinked parent, another letter
 * case). When another registration names that same directory, as when a moved folder left a link at
 * its old path and was registered again at its new one, only this registration's own spellings are:
 * its path and the root it recorded. Matching by directory would end the surviving registration's
 * grant, workspaces, binding and runs (#4667).
 */
export interface RemovedRepository {
  readonly projectPath: string;
  /** Whether a workspace's or run's repository root is this registration's. */
  readonly owns: (root: string) => boolean;
  readonly grantRepositoryIds: readonly string[];
  /** The repository id the `task-workspace.repository.*` lines name, for the removal's line. */
  readonly repositoryId: string;
}

export function removedRepository(
  deps: Pick<UiHandlerDeps, "store">,
  projectPath: string,
): RemovedRepository {
  const recorded = registeredCanonicalRoot(deps, projectPath);
  const ownSpellings = new Set(recorded === undefined ? [projectPath] : [projectPath, recorded]);
  const shared = deps.store
    .listProjects()
    .some((project) => project.path !== projectPath && isSameDirectory(project.path, projectPath));
  return {
    projectPath,
    owns: shared
      ? (root): boolean => ownSpellings.has(root)
      : (root): boolean => ownSpellings.has(root) || isSameDirectory(root, projectPath),
    grantRepositoryIds: grantRepositoryIds(projectPath, recorded, shared),
    repositoryId: deriveRepositoryId(recorded ?? projectPath),
  };
}

/**
 * Every id a decision about this repository may be stored under. A grant is keyed by the root's
 * canonical path, so the root the registration recorded names it, not whatever the spelling resolves
 * to now: a link that broke or was repointed would revoke nothing, or another folder's grant. The
 * spelling's current target, as resolved and as the operating system has it on record, is added only while it is still that same directory (it may differ in
 * letter case on a case-insensitive disk) and no other registration names it. Without a recorded root the spelling's resolution is all there is, unless
 * another registration names that directory: its grant is that registration's, and only the
 * spelling itself is left to name this one's (#4667).
 */
function grantRepositoryIds(
  projectPath: string,
  recorded: string | undefined,
  shared: boolean,
): readonly string[] {
  if (recorded === undefined && shared) return [deriveRepositoryId(projectPath)];
  const current = [
    githubIssueReaderRepositoryId(projectPath),
    presentRepositoryId(projectPath),
  ].filter((id) => id !== undefined);
  if (recorded === undefined)
    return current.length === 0 ? [deriveRepositoryId(projectPath)] : [...new Set(current)];
  const own = !shared && isSameDirectory(projectPath, recorded) ? current : [];
  return [...new Set([deriveRepositoryId(recorded), ...own])];
}

/** The Keiko-owned workspaces bound to this repository, read while the repository is registered. */
export function workspacesOfRepository(
  deps: Pick<UiHandlerDeps, "workspaceLifecycle">,
  repository: RemovedRepository,
  reportFailure: RemovalCleanupReporter,
): readonly WorkspaceInstance[] {
  try {
    const instances = deps.workspaceLifecycle?.listAll() ?? [];
    return instances.filter((instance) => repository.owns(instance.repositoryRoot));
  } catch (error) {
    // An inventory that cannot be read names no worktree to remove; the removal still goes ahead.
    reportFailure(error, "workspace-cleanup");
    return [];
  }
}

/**
 * Whether the stored active pointer names one of this repository's workspaces. The stored pointer
 * decides, not the proven binding: a Local checkout whose branch or folder drifted reads as unbound
 * yet would come back once it returns, bound to a repository that is gone (#4667).
 */
export function activeWorkspaceBelongsTo(
  deps: Pick<UiHandlerDeps, "workspaceLifecycle">,
  repository: RemovedRepository,
  reportFailure: RemovalCleanupReporter,
): boolean {
  try {
    const root = deps.workspaceLifecycle?.activeRepositoryRoot();
    return root !== undefined && repository.owns(root);
  } catch (error) {
    // A pointer that cannot be read is no binding to detach.
    reportFailure(error, "binding-read");
    return false;
  }
}

export interface RemovedWorkspaceCounts {
  /** Managed task worktrees the governed cleanup removed with their records. */
  readonly removed: number;
  /** Worktrees left in place: unfinished, holding changes, or not provably Keiko's own. */
  readonly kept: number;
  /**
   * The kept worktrees whose removal was attempted and refused or failed (holding changes, locked,
   * outside the managed root). An unfinished worktree is skipped on purpose and is not counted here.
   */
  readonly refused: number;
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
  if (cleanup === undefined) return { removed: 0, kept: managed.length, refused: 0 };
  let removed = 0;
  let refused = 0;
  for (const instance of managed) {
    if (!isCleanupEligibleLifecycleState(instance.lifecycleState)) continue;
    try {
      // One repository's worktrees share its worktree administration (.git/worktrees) and each
      // governed removal takes the lifecycle lock, so they run in turn.
      const done = await removeManagedWorkspace(cleanup, instance, correlationId); // NOSONAR typescript:S9382 -- shared .git/worktrees, removed in turn
      if (done) removed += 1;
      else refused += 1;
    } catch (error) {
      refused += 1;
      reportFailure(error, "workspace-cleanup");
    }
  }
  return { removed, kept: managed.length - removed, refused };
}

/**
 * Drops the retained runtime sessions of tasks that no longer exist, at once rather than at the
 * next retention or restart, so the removed repository's conversation history does not outlive it.
 * Returns how many entries a process still holds open; the next pruning retries them.
 */
export function pruneRetainedSessions(
  deps: Pick<UiHandlerDeps, "codingRuntimeOrchestrator">,
  reportFailure: RemovalCleanupReporter,
): number {
  try {
    return deps.codingRuntimeOrchestrator?.pruneRetainedSessions() ?? 0;
  } catch (error) {
    reportFailure(error, "session-prune");
    return 0;
  }
}

/** An undo that a crash cut off keeps paths and contents: what is left of it goes with its task. */
export function pruneOpenReverts(
  deps: Pick<UiHandlerDeps, "pruneOpenReverts">,
  reportFailure: RemovalCleanupReporter,
): void {
  try {
    deps.pruneOpenReverts?.();
  } catch (error) {
    reportFailure(error, "open-revert-prune");
  }
}
