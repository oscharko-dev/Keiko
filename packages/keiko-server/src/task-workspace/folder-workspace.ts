// The folder workspace: an ordinary directory that is NOT a Git repository, bound in place so the
// Coding Workbench works in any folder (owner decision 2026-10-30, ADR-0124 D2). It is the Local
// checkout without its repository: no branch is switched, no worktree is created, and no HEAD is
// read, because a folder has none. Repository delivery stays an optional capability of a workspace
// that has a repository; here those tools refuse with the closed reason `repository-required`.
//
// It reuses the active-workspace pointer, the persisted instance store and the lifecycle evidence of
// the managed and Local workspaces, so every consumer that already understands `executionLocation:
// "local"` (list filters, reconciliation, health, cleanup, root access) treats a folder the same way.
// The identity is the directory's filesystem identity, so a folder replaced under the same path is a
// different workspace and the bound pointer fails closed.

import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { TaskWorkspaceLifecycleState } from "@oscharko-dev/keiko-contracts";
import {
  FOLDER_WORKSPACE_BRANCH,
  FOLDER_WORKSPACE_ID_PREFIX,
  TASK_WORKSPACE_SCHEMA_VERSION,
  folderWorkspaceHead,
  type WorkspaceInstance,
} from "@oscharko-dev/keiko-contracts/runtime/task-workspace";

import { readProductionWorkspaceHead } from "../coding-runtime/productionWorkspaceHeadReader.js";
import type { UiStore } from "../store/types.js";
import type { ActiveWorkspacePointerStore } from "./active-store.js";
import {
  recordWorkspaceSelection,
  type WorkspaceSelectionEvidenceDeps,
  type WorkspaceSelectionOutcome,
} from "./activity-log.js";
import { buildBinding } from "./binding.js";
import {
  isCanonicalLocalRoot,
  isRegisteredLocalRoot,
  keikoOwnRootRefused,
} from "./canonical-root.js";
import { TaskWorkspaceError } from "./errors.js";
import { deriveRepositoryId } from "./naming.js";
import type { WorkspaceInstanceStore } from "./store.js";
import type { WorkspaceDriftCause } from "./evidence.js";
import type { ActiveWorkspaceView, BoundWorkspaceView } from "./types.js";

/** The in-place workspace re-proof, or the cause that refused it. */
export type InPlaceViewResult =
  { readonly view: BoundWorkspaceView } | { readonly cause: WorkspaceDriftCause };

export const FOLDER_PREFIX = FOLDER_WORKSPACE_ID_PREFIX;

export interface FolderSelectionRequest {
  readonly root: string;
  readonly requestedBy: string;
  readonly correlationId?: string;
  /** The person chose their own folder for this Workbench (see `OwnFolderChoice`). */
  readonly placeChosen?: boolean | undefined;
  /** Reselecting a persisted record: the folder must still have the identity it was saved with. */
  readonly expectedWorkspaceId?: string;
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * A persisted Local or folder ID names one directory identity. When the registered root now holds
 * another one (a re-clone, a replaced `.git` or folder), reselecting the old ID must not switch or
 * bind the replacement; the person selects the repository or folder again.
 */
export function requireUnchangedWorkspaceIdentity(
  expectedWorkspaceId: string | undefined,
  actualWorkspaceId: string,
): void {
  if (expectedWorkspaceId === undefined || expectedWorkspaceId === actualWorkspaceId) return;
  throw new TaskWorkspaceError(
    "WORKSPACE_NOT_FOUND",
    "This repository or folder has changed since the task used it; select it again.",
  );
}

// The directory's filesystem identity: the registered path plus its device and inode, so a folder
// deleted and recreated under the same path is a different workspace (ino is 0 where unsupported).
function folderIdentity(root: string): string {
  const stat = statSync(root);
  return digest(`folder\0${root}\0${String(stat.dev)}\0${String(stat.ino)}`);
}

function folderWorkspaceId(identity: string): string {
  return `${FOLDER_PREFIX}${identity}`;
}

function folderTaskId(identity: string): string {
  return `coding-workbench-folder-${identity.slice(0, 16)}`;
}

// A `.git` entry (a directory, or the file a linked worktree has) marks a repository even before
// its first commit, when HEAD names no object yet; a readable HEAD marks one too. Neither check can
// throw (`readProductionWorkspaceHead` answers undefined for anything it cannot read).
function isGitRepository(root: string): boolean {
  return existsSync(join(root, ".git")) || readProductionWorkspaceHead(root, root) !== undefined;
}

function folderInstance(
  root: string,
  identity: string,
  atIso: string,
  previous: WorkspaceInstance | undefined,
): WorkspaceInstance {
  const workspaceId = folderWorkspaceId(identity);
  return {
    schemaVersion: TASK_WORKSPACE_SCHEMA_VERSION,
    workspaceId,
    taskId: folderTaskId(identity),
    repositoryId: deriveRepositoryId(root),
    repositoryRoot: root,
    baseBranch: FOLDER_WORKSPACE_BRANCH,
    taskBranch: FOLDER_WORKSPACE_BRANCH,
    executionLocation: "local",
    workspaceKind: "folder",
    managedWorktreePath: root,
    gitdirIdentity: identity,
    lifecycleState: "active",
    health: "healthy",
    lock: null,
    createdAt: previous?.createdAt ?? atIso,
    updatedAt: atIso,
    lastVerifiedAt: atIso,
    lastVerifiedHead: folderWorkspaceHead(identity),
    driftMarkers: [],
    recoveryHints: [],
    auditCorrelationId: workspaceId,
  };
}

/** The persisted folder workspace, re-proven against the live directory. */
export function folderView(
  store: UiStore,
  instances: WorkspaceInstanceStore,
  workspaceId: string,
  correlationId: string | undefined,
): InPlaceViewResult {
  const persisted = instances.getById(workspaceId);
  if (persisted?.workspaceKind !== "folder") return { cause: "instance-record-missing" };
  const root = persisted.repositoryRoot;
  if (!isRegisteredLocalRoot(store, root, correlationId)) return { cause: "root-unregistered" };
  if (!isCanonicalLocalRoot(root)) return { cause: "root-not-canonical" };
  if (folderWorkspaceId(folderIdentity(root)) !== workspaceId)
    return { cause: "folder-identity-changed" };
  const instance: WorkspaceInstance = { ...persisted, lastVerifiedAt: new Date().toISOString() };
  return { view: { instance, binding: buildBinding(instance) } };
}

function isCanonicalFolder(root: string): boolean {
  try {
    return isCanonicalLocalRoot(root);
  } catch (cause) {
    throw new TaskWorkspaceError("UNSAFE_PATH", "The folder could not be inspected.", [], {
      cause,
    });
  }
}

function requireFolderRoot(store: UiStore, root: string, correlationId?: string): string {
  // Keiko's own folders are refused by name, not as an unregistered folder (#4847).
  if (keikoOwnRootRefused(root, correlationId))
    throw new TaskWorkspaceError(
      "UNSAFE_PATH",
      "Keiko keeps its own program or data in this folder. Choose another folder.",
    );
  if (!isRegisteredLocalRoot(store, root, correlationId)) {
    throw new TaskWorkspaceError("MISSING_REPOSITORY", "Select a registered folder.");
  }
  if (!isCanonicalFolder(root)) {
    throw new TaskWorkspaceError("UNSAFE_PATH", "The folder is not a plain, canonical directory.");
  }
  if (isGitRepository(root)) {
    throw new TaskWorkspaceError(
      "FOLDER_IS_REPOSITORY",
      "This folder is a Git repository; select it as a repository instead.",
    );
  }
  return folderIdentity(root);
}

function recordFolderSelection(
  deps: WorkspaceSelectionEvidenceDeps,
  request: FolderSelectionRequest,
  identity: string,
  outcome: Pick<WorkspaceSelectionOutcome, "startedAt" | "fromState" | "error">,
): void {
  recordWorkspaceSelection(deps, {
    ...outcome,
    workspaceId: folderWorkspaceId(identity),
    taskId: folderTaskId(identity),
    correlationId: request.correlationId,
    placeChoice: request.placeChosen === true ? "person" : undefined,
    workspaceKind: "folder",
  });
}

function classifiedSelectionFailure(cause: unknown): TaskWorkspaceError {
  return cause instanceof TaskWorkspaceError
    ? cause
    : new TaskWorkspaceError("PROVISIONING_FAILED", "The folder could not be selected.", [], {
        cause,
      });
}

function activateFolder(
  request: FolderSelectionRequest,
  identity: string,
  instances: WorkspaceInstanceStore,
  pointerStore: ActiveWorkspacePointerStore,
  getActive: () => ActiveWorkspaceView | undefined,
): ActiveWorkspaceView {
  const atIso = new Date().toISOString();
  const workspaceId = folderWorkspaceId(identity);
  return pointerStore.transaction(() => {
    instances.upsert(folderInstance(request.root, identity, atIso, instances.getById(workspaceId)));
    pointerStore.set({
      workspaceId,
      setBy: request.requestedBy,
      atIso,
      placeChosen: request.placeChosen === true,
    });
    const active = getActive();
    if (active === undefined) {
      throw new TaskWorkspaceError("POINTER_DRIFT", "The folder could not be verified.");
    }
    return active;
  });
}

/** Binds a registered ordinary folder as the active workspace, in place and without Git. */
export function selectFolderWorkspace(
  request: FolderSelectionRequest,
  store: UiStore,
  instances: WorkspaceInstanceStore,
  pointerStore: ActiveWorkspacePointerStore,
  getActive: () => ActiveWorkspaceView | undefined,
  deps: WorkspaceSelectionEvidenceDeps,
): ActiveWorkspaceView {
  const startedAt = deps.now();
  let identity = digest(request.root);
  let fromState: TaskWorkspaceLifecycleState | undefined;
  try {
    identity = requireFolderRoot(store, request.root, request.correlationId);
    requireUnchangedWorkspaceIdentity(request.expectedWorkspaceId, folderWorkspaceId(identity));
    fromState = instances.getById(folderWorkspaceId(identity))?.lifecycleState;
    const active = activateFolder(request, identity, instances, pointerStore, getActive);
    recordFolderSelection(deps, request, identity, { startedAt, fromState });
    return active;
  } catch (cause) {
    const error = classifiedSelectionFailure(cause);
    recordFolderSelection(deps, request, identity, { startedAt, fromState, error });
    throw error;
  }
}
