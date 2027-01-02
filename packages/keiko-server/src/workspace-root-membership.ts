import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type {
  WorkspaceManifest,
  WorkspaceRootDescriptor,
  WorkspaceRootIdentityDigest,
  WorkspaceRootRef,
} from "@oscharko-dev/keiko-contracts";
import type {
  ProjectReadDenial,
  ProjectWithAvailability,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { containsPath } from "@oscharko-dev/keiko-git";
import { pathDenialCauseAsyncRecorded } from "./files-deny.js";
import { chatDataFolderDenial } from "./launch-directory.js";
import { recordWorkspaceRootDenied } from "./workspace-root-denial-log.js";
import type { UiHandlerDeps } from "./deps.js";
import {
  UiStoreError,
  uiDbOverlapsProject,
  isProjectAvailable,
  type Project,
  type UiStore,
} from "./store/index.js";
import { parseWorkspaceManifestRecord } from "./workspace-manifests.js";
import { inspectWorkspaceRootIdentity } from "./workspace-root-identity.js";

export type WorkspaceRootMembershipFailure =
  | "ROOT_UNRESOLVED"
  | "IDENTITY_UNREADABLE"
  | "FILESYSTEM_IDENTITY_UNSUPPORTED"
  | "IDENTITY_DRIFT"
  | "NOT_A_MEMBER";

export class WorkspaceRootMembershipError extends Error {
  public constructor(public readonly failure: WorkspaceRootMembershipFailure) {
    super("Workspace root membership is unavailable.");
    this.name = "WorkspaceRootMembershipError";
  }
}

export interface CurrentWorkspaceRootMembership {
  readonly workspaceId: string;
  readonly rootRef: WorkspaceRootRef;
  readonly rootIdentityDigest: WorkspaceRootIdentityDigest;
  readonly objectIdentityDigest: string;
  readonly realRoot: string;
}

interface IndexedWorkspaceRoot {
  readonly workspaceId: string;
  readonly root: WorkspaceRootDescriptor;
  readonly objectIdentityDigest: string | undefined;
  readonly projectPath: string | undefined;
}

type WorkspaceRootMembershipSnapshot = ReadonlyMap<string, IndexedWorkspaceRoot>;

function unavailable(failure: WorkspaceRootMembershipFailure): never {
  throw new WorkspaceRootMembershipError(failure);
}

function canonicalRoot(rootInput: string): string {
  try {
    return realpathSync.native(rootInput);
  } catch {
    return unavailable("ROOT_UNRESOLVED");
  }
}

function membershipSnapshot(store: UiStore): WorkspaceRootMembershipSnapshot {
  const roots = new Map<string, IndexedWorkspaceRoot>();
  for (const record of store.listWorkspaceManifestRecords()) {
    const manifest: WorkspaceManifest = parseWorkspaceManifestRecord(record);
    for (const root of manifest.roots) {
      const project = record.rootProjects.find(
        (candidate): boolean => candidate.rootRef === root.rootRef,
      );
      roots.set(root.canonicalRoot, {
        workspaceId: manifest.workspaceId,
        root,
        objectIdentityDigest: project?.objectIdentityDigest ?? undefined,
        projectPath: project?.projectPath,
      });
    }
  }
  return roots;
}

type DurableWorkspaceRootIdentity = ReturnType<typeof inspectWorkspaceRootIdentity> & {
  readonly objectIdentityDigest: string;
};

function rootIdentityMatches(
  inspected: ReturnType<typeof inspectWorkspaceRootIdentity>,
  root: WorkspaceRootDescriptor,
  storedObjectIdentityDigest: string | undefined,
): inspected is DurableWorkspaceRootIdentity {
  return (
    inspected.rootRef === root.rootRef &&
    inspected.identityDigest === root.identityDigest &&
    inspected.objectIdentityDigest !== undefined &&
    inspected.objectIdentityDigest === storedObjectIdentityDigest
  );
}

function resolveCanonicalWorkspaceRootMembership(
  realRoot: string,
  snapshot: WorkspaceRootMembershipSnapshot,
): CurrentWorkspaceRootMembership {
  const indexed = snapshot.get(realRoot);
  if (indexed === undefined) return unavailable("NOT_A_MEMBER");
  let inspected: ReturnType<typeof inspectWorkspaceRootIdentity>;
  try {
    inspected = inspectWorkspaceRootIdentity(realRoot);
  } catch {
    return unavailable("IDENTITY_UNREADABLE");
  }
  if (inspected.objectIdentityUnsupported) {
    return unavailable("FILESYSTEM_IDENTITY_UNSUPPORTED");
  }
  if (!rootIdentityMatches(inspected, indexed.root, indexed.objectIdentityDigest)) {
    return unavailable("IDENTITY_DRIFT");
  }
  return {
    workspaceId: indexed.workspaceId,
    rootRef: indexed.root.rootRef,
    rootIdentityDigest: indexed.root.identityDigest,
    objectIdentityDigest: inspected.objectIdentityDigest,
    realRoot,
  };
}

function registeredWorkspaceRoot(
  projectPath: string,
  snapshot: WorkspaceRootMembershipSnapshot,
): string | undefined {
  try {
    const root = canonicalRoot(projectPath);
    // Merely reaching a current workspace is insufficient: this exact registration must own
    // its manifest association. A link pointing elsewhere no longer denotes that choice.
    if (snapshot.get(root)?.projectPath !== projectPath) return undefined;
    return resolveCanonicalWorkspaceRootMembership(root, snapshot).realRoot;
  } catch (error) {
    if (error instanceof WorkspaceRootMembershipError) return undefined;
    throw error;
  }
}

/**
 * The single membership and identity decision for user-connected workspace roots. Files may still
 * browse an arbitrary folder, but governed workspace capabilities and recovery protection consume
 * this closed decision so a project row alone can never masquerade as current membership.
 */
export function resolveCurrentWorkspaceRootMembership(
  store: UiStore,
  rootInput: string,
): CurrentWorkspaceRootMembership {
  const realRoot = canonicalRoot(rootInput);
  let snapshot: WorkspaceRootMembershipSnapshot;
  try {
    snapshot = membershipSnapshot(store);
  } catch {
    return unavailable("ROOT_UNRESOLVED");
  }
  return resolveCanonicalWorkspaceRootMembership(realRoot, snapshot);
}

export function hasCurrentWorkspaceRootMembership(store: UiStore, rootInput: string): boolean {
  try {
    resolveCurrentWorkspaceRootMembership(store, rootInput);
    return true;
  } catch {
    return false;
  }
}

/** Whether the Files and Git routes would read this folder; the project is listed either way. */
export interface ReadabilityScope {
  readonly correlationId?: string | undefined;
}

// One request probes a folder once: the answer, and so the denial line it records, is kept for the
// request's own scope object and dies with it, so a request that lists projects and then builds an
// envelope for one of them leaves a single line per denied path.
const readabilityByScope = new WeakMap<
  object,
  Map<string, Promise<ProjectReadDenial | undefined>>
>();

/** Why the Files and Git routes would refuse this folder, or undefined when they would read it. */
export function projectReadDenial(
  project: Project,
  scope: ReadabilityScope,
): Promise<ProjectReadDenial | undefined> {
  let probed = readabilityByScope.get(scope);
  if (probed === undefined) {
    probed = new Map();
    readabilityByScope.set(scope, probed);
  }
  let denial = probed.get(project.path);
  if (denial === undefined) {
    denial = pathDenialCauseAsyncRecorded(project.path, scope.correlationId);
    probed.set(project.path, denial);
  }
  return denial;
}

/** Both new and registered Chat roots must be outside the data folder before persistence. */
export async function assertChatPathAllowed(
  path: string,
  deps: UiHandlerDeps,
  scope: ReadabilityScope,
): Promise<void> {
  const cause = await chatDataFolderDenial(path);
  if (cause === undefined && !uiDbOverlapsProject(deps.uiDbPath, path)) return;
  // Selection may already have logged this folder while filtering registered projects.
  // Always check the current names above, even when the earlier probe was successful.
  if ((await readabilityByScope.get(scope)?.get(path)) === undefined)
    recordWorkspaceRootDenied(
      {
        reason:
          cause === "unresolvable-name" ? "installation-name-unresolvable" : "keiko-data-folder",
        failureKind: "DENIED",
        errorKind: "authority-denied",
      },
      scope,
    );
  throw new UiStoreError("INVALID_PATH", "This folder cannot keep a Chat.", 403);
}

export async function projectReadable(project: Project, scope: ReadabilityScope): Promise<boolean> {
  return (await projectReadDenial(project, scope)) === undefined;
}

// The listing's readability pair: `readable`, and the closed cause when the folder is refused, so a
// repository list can tell Keiko's own folders from a person's inaccessible one (#4667).
function readability(
  denial: ProjectReadDenial | undefined,
): Pick<ProjectWithAvailability, "readable" | "readDenial"> {
  return denial === undefined ? { readable: true } : { readable: false, readDenial: denial };
}

export async function projectWithWorkspaceAvailability(
  store: UiStore,
  project: Project,
  scope: ReadabilityScope,
): Promise<ProjectWithAvailability> {
  const [listed] = await projectsWithWorkspaceAvailability(store, [project], scope);
  if (listed === undefined) throw new Error("Project availability projection is missing.");
  return listed;
}

export async function projectsWithWorkspaceAvailability(
  store: UiStore,
  projects: readonly Project[],
  scope: ReadabilityScope,
): Promise<readonly ProjectWithAvailability[]> {
  // A folder whose name cannot be settled is listed unreadable (`unresolvable-name`), never readable.
  const listed = await Promise.all(
    projects.map(async (project) => ({
      project,
      readability: readability(await projectReadDenial(project, scope)),
    })),
  );
  let snapshot: WorkspaceRootMembershipSnapshot;
  try {
    snapshot = membershipSnapshot(store);
  } catch {
    return listed.map(({ project, readability }): ProjectWithAvailability => ({
      ...project,
      available: isProjectAvailable(project),
      ...readability,
      workspaceAvailable: false,
    }));
  }
  return listed.map(({ project, readability }): ProjectWithAvailability => {
    const workspaceRoot =
      readability.readable === true ? registeredWorkspaceRoot(project.path, snapshot) : undefined;
    return {
      ...project,
      available: isProjectAvailable(project),
      ...readability,
      workspaceAvailable: workspaceRoot !== undefined,
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    };
  });
}

/**
 * Internal managed worktrees need durable project records for exact-root trust and verification,
 * but they are not human-selected project-catalog entries.
 */
export function userFacingProjects(
  projects: readonly Project[],
  managedTaskWorkspaceRoot: string | undefined,
): readonly Project[] {
  if (managedTaskWorkspaceRoot === undefined) return projects;
  const managedRoot = resolve(managedTaskWorkspaceRoot);
  return projects.filter((project) => !containsPath(managedRoot, resolve(project.path)));
}
