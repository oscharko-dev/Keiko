// Shared server-side identity for M11 workspace roots. The identity includes the canonical path
// and filesystem object fields so replacing a directory at the same path changes the digest.

import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import type { WorkspaceRootIdentityDigest, WorkspaceRootRef } from "@oscharko-dev/keiko-contracts";
import type { Project, UiStore } from "./store/types.js";
import { UiStoreError, projectIdentityChanged } from "./store/errors.js";
import { validateProjectPath } from "./store/validation.js";
import { isExpectedWorkspaceRootFailure } from "./workspace-root-denial-log.js";

const REFERENCE_HEX_CHARS = 40;

export interface WorkspaceRootIdentity {
  readonly canonicalRoot: string;
  readonly identityDigest: WorkspaceRootIdentityDigest;
  /**
   * Server-private identity for the filesystem object itself. Unlike `identityDigest`, this does
   * not contain a path and retains exact bigint stat fields. `undefined` means the filesystem
   * cannot provide a durable creation identity, so persisted authority must fail closed.
   */
  readonly objectIdentityDigest: string | undefined;
  /** True when stat succeeded but this filesystem reports no durable creation-time identity. */
  readonly objectIdentityUnsupported: boolean;
  readonly rootRef: WorkspaceRootRef;
  readonly device: number;
  readonly inode: number;
  readonly mode: number;
  readonly ownerUid: number;
}

function framedDigest(domain: string, parts: readonly string[]): string {
  const hash = createHash("sha256");
  hash.update(`${String(domain.length)}:${domain}`);
  for (const part of parts) hash.update(`${String(part.length)}:${part}`);
  return hash.digest("hex");
}

function rootReference(canonicalRoot: string): WorkspaceRootRef {
  const digest = framedDigest("keiko.m11.root-ref.v1", [canonicalRoot]);
  return `root-${digest.slice(0, REFERENCE_HEX_CHARS)}` as WorkspaceRootRef;
}

export function deriveWorkspaceRootRef(canonicalRoot: string): WorkspaceRootRef {
  return rootReference(canonicalRoot);
}

/**
 * The filesystem identity digest for a path that is already canonical. Callers that resolved and
 * alias-checked the root earlier use this to re-derive the same digest without repeating the
 * alias rejection — re-imposing it would reject a legitimately canonical root reached through a
 * symlinked parent, which is exactly how the debug capsule receives its execution root.
 */
export function workspaceRootIdentityDigestFor(
  canonicalRoot: string,
  stat: { readonly dev: number; readonly ino: number; readonly mode: number; readonly uid: number },
): WorkspaceRootIdentityDigest {
  return framedDigest("keiko.m11.root-identity.fs.v1", [
    canonicalRoot,
    String(stat.dev),
    String(stat.ino),
    String(stat.mode),
    String(stat.uid),
  ]) as WorkspaceRootIdentityDigest;
}

export function workspaceRootObjectIdentityDigestFor(stat: {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeNs: bigint;
}): string | undefined {
  if (stat.birthtimeNs <= 0n) return undefined;
  return framedDigest("keiko.m11.root-object.fs.v1", [
    String(stat.dev),
    String(stat.ino),
    String(stat.birthtimeNs),
  ]);
}

export function workspaceRootObjectIdentityFor(stat: {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeNs: bigint;
}): { readonly digest: string | undefined; readonly unsupported: boolean } {
  const digest = workspaceRootObjectIdentityDigestFor(stat);
  return { digest, unsupported: stat.birthtimeNs <= 0n };
}

export function inspectWorkspaceRootIdentity(path: string): WorkspaceRootIdentity {
  const supplied = lstatSync(path);
  if (supplied.isSymbolicLink()) throw new Error("WORKSPACE_ROOT_ALIAS_DENIED");
  // `.native` (#2615) returns the on-disk canonical spelling on case-insensitive filesystems.
  // Otherwise the caller's casing survives realpath, and the same directory keyed as
  // `/Users/Alice/proj` and `/users/alice/proj` produces distinct identity digests and root
  // references — two independent trust states over one filesystem object.
  const canonicalRoot = realpathSync.native(path);
  const stat = lstatSync(canonicalRoot, { bigint: true });
  if (!stat.isDirectory()) throw new Error("WORKSPACE_ROOT_INVALID");
  const legacyStat = {
    dev: Number(stat.dev),
    ino: Number(stat.ino),
    mode: Number(stat.mode),
    uid: Number(stat.uid),
  };
  // Through the exported helper, not a second inline copy of the same framed digest. The producer
  // and the debug-launch validator drifting onto two formulas is exactly what broke every Linux
  // debug launch in #2643; two derivations of one digest in one file is the same latent defect,
  // one edit away.
  const identityDigest = workspaceRootIdentityDigestFor(canonicalRoot, legacyStat);
  const objectIdentity = workspaceRootObjectIdentityFor(stat);
  return Object.freeze({
    canonicalRoot,
    identityDigest,
    objectIdentityDigest: objectIdentity.digest,
    objectIdentityUnsupported: objectIdentity.unsupported,
    rootRef: rootReference(canonicalRoot),
    device: legacyStat.dev,
    inode: legacyStat.ino,
    mode: legacyStat.mode,
    ownerUid: legacyStat.uid,
  });
}

type ProjectIdentityIndex = Pick<
  UiStore,
  "listProjects" | "findWorkspaceManifestRecordByRoot" | "findWorkspaceManifestRecordByProject"
>;

function currentProjectRootReference(
  path: string,
  onUnreadable?: () => void,
): WorkspaceRootRef | undefined {
  try {
    return deriveWorkspaceRootRef(realpathSync.native(path));
  } catch (error) {
    if (onUnreadable !== undefined && isUnreadableFolder(error)) {
      onUnreadable();
      return undefined;
    }
    if (!isExpectedWorkspaceRootFailure(error)) throw error;
    return undefined;
  }
}

// A folder that is gone is no finding; one the system refuses to resolve is.
function isUnreadableFolder(error: unknown): boolean {
  if (!(error instanceof Error && "code" in error)) return false;
  return error.code !== "ENOENT" && error.code !== "ENOTDIR";
}

function manifestProjectPath(
  membership: NonNullable<ReturnType<ProjectIdentityIndex["findWorkspaceManifestRecordByRoot"]>>,
  rootRef: WorkspaceRootRef,
): string | undefined {
  return membership.rootProjects.find((root) => root.rootRef === rootRef)?.projectPath;
}

function legacyProjectHasRoot(
  index: ProjectIdentityIndex,
  project: Project,
  rootRef: WorkspaceRootRef,
  onUnreadable: () => void,
): boolean {
  if (index.findWorkspaceManifestRecordByProject(project.path) !== undefined) return false;
  try {
    const path = validateProjectPath(project.path, { mustExist: false });
    // A stored folder that cannot be read is no match; it must not stop the start of another one.
    return currentProjectRootReference(path, onUnreadable) === rootRef;
  } catch (error) {
    if (!(error instanceof UiStoreError)) throw error;
    return false;
  }
}

/** Resolve an ambient launch against existing rows without backfilling membership or trust. */
export function findAmbientLaunchProject(
  index: ProjectIdentityIndex,
  path: string,
  onUnreadable: () => void = () => undefined,
): Project | undefined {
  const projects = index.listProjects();
  const exact = projects.find((project) => project.path === path);
  if (exact !== undefined || projects.length === 0) return exact;
  const rootRef = currentProjectRootReference(path);
  if (rootRef === undefined) return undefined;
  const membership = index.findWorkspaceManifestRecordByRoot(rootRef);
  if (membership !== undefined) {
    const stored = manifestProjectPath(membership, rootRef);
    if (stored === undefined || currentProjectRootReference(stored) !== rootRef) return undefined;
    return projects.find((project) => project.path === stored);
  }
  return latestLegacyProjectForRoot(index, projects, rootRef, onUnreadable);
}

function latestLegacyProjectForRoot(
  index: ProjectIdentityIndex,
  projects: readonly Project[],
  rootRef: WorkspaceRootRef,
  onUnreadable: () => void,
): Project | undefined {
  // V15 backfilled only the latest project. An older row still keeps its lexical identity and
  // recency when the same filesystem directory is named again at launch.
  let latest: Project | undefined;
  for (const project of projects) {
    if (latest !== undefined && latest.lastOpenedAt >= project.lastOpenedAt) continue;
    if (legacyProjectHasRoot(index, project, rootRef, onUnreadable)) latest = project;
  }
  return latest;
}

function currentRegisteredProjectPath(
  index: ProjectIdentityIndex,
  requestedPath: string,
  rootRef: WorkspaceRootRef,
): string {
  const membership = index.findWorkspaceManifestRecordByRoot(rootRef);
  const registeredPath =
    membership === undefined ? requestedPath : manifestProjectPath(membership, rootRef);
  if (registeredPath === undefined || currentProjectRootReference(registeredPath) !== rootRef)
    throw projectIdentityChanged();
  return registeredPath;
}

/**
 * The registration that already covers this folder, also when it was registered under another
 * spelling (a symlinked parent, another letter case). `undefined` leaves the decision to
 * registration, which adds a new folder and refuses a changed identity.
 */
export function findRegisteredWorkspaceProjectPath(
  index: ProjectIdentityIndex,
  path: string,
): string | undefined {
  const isListed = (candidate: string): boolean =>
    index.listProjects().some((project) => project.path === candidate);
  if (isListed(path)) return path;
  const rootRef = currentProjectRootReference(path);
  if (rootRef === undefined) return undefined;
  const registeredPath = index
    .findWorkspaceManifestRecordByRoot(rootRef)
    ?.rootProjects.find((root) => root.rootRef === rootRef)?.projectPath;
  if (registeredPath === undefined || !isListed(registeredPath)) return undefined;
  return currentProjectRootReference(registeredPath) === rootRef ? registeredPath : undefined;
}

/** Read-only registered project identity; this grants no governed workspace authority. */
export function resolveRegisteredWorkspaceProjectPath(
  index: ProjectIdentityIndex,
  path: string,
  options: { readonly preserveLegacyProjectIdentity?: boolean } = {},
): string {
  const requestedPath = validateProjectPath(path, { mustExist: true });
  const rootRef = currentProjectRootReference(requestedPath);
  if (rootRef === undefined) throw projectIdentityChanged();
  const recorded = index.findWorkspaceManifestRecordByProject(requestedPath);
  // V15 intentionally migrates only the most-recent project. Ordinary Chat retains an older
  // project's lexical conversation identity without adding membership or governed authority.
  if (
    recorded === undefined &&
    options.preserveLegacyProjectIdentity === true &&
    index.listProjects().some((project) => project.path === requestedPath)
  )
    return requestedPath;
  if (
    recorded !== undefined &&
    !recorded.rootProjects.some(
      (root) => root.projectPath === requestedPath && root.rootRef === rootRef,
    )
  )
    throw projectIdentityChanged();
  return currentRegisteredProjectPath(index, requestedPath, rootRef);
}
