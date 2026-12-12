// Issue #2524, ADR-0147 — server-owned multi-root workspace model. Every mutation validates one
// explicit current-root dispatch, rebuilds the closed manifest, and delegates the manifest/trust
// transition to one SQLite transaction through UiStore.

import {
  validateWorkspaceManifest,
  validateWorkspaceRootDispatch,
  WORKSPACE_MANIFEST_MAX_ROOTS,
} from "@oscharko-dev/keiko-contracts/runtime/workspace-manifest";
import type {
  WorkspaceBindingV2,
  WorkspaceManifest,
  WorkspaceRootDescriptor,
  WorkspaceRootDispatch,
  WorkspaceRootRef,
} from "@oscharko-dev/keiko-contracts";
import { contentFreeErrorClass } from "./diagnostics-log.js";
import {
  canonicalProjectPathKey,
  type Project,
  type UiStore,
  type WorkspaceManifestRecordRow,
  type WorkspaceManifestRootProject,
} from "./store/index.js";
import { buildBinding } from "./task-workspace/binding.js";
import {
  inspectWorkspaceRootDescriptor,
  reviseWorkspaceManifest,
} from "./workspace-manifest-identity.js";
import { inspectWorkspaceRootIdentity } from "./workspace-root-identity.js";

export type WorkspaceManifestErrorCode =
  | "WORKSPACE_MANIFEST_UNAVAILABLE"
  | "WORKSPACE_DISPATCH_INVALID"
  | "WORKSPACE_DISPATCH_STALE"
  | "WORKSPACE_ROOT_NOT_MEMBER"
  | "WORKSPACE_ROOT_IDENTITY_CHANGED"
  | "WORKSPACE_ROOT_ALREADY_BOUND"
  | "WORKSPACE_ROOT_LIMIT_REACHED"
  | "WORKSPACE_LAST_ROOT"
  | "WORKSPACE_ROOT_SET_INVALID"
  | "WORKSPACE_PROJECT_NOT_FOUND"
  | "WORKSPACE_REVISION_CONFLICT";

export class WorkspaceManifestError extends Error {
  public readonly code: WorkspaceManifestErrorCode;

  public constructor(code: WorkspaceManifestErrorCode, message: string) {
    super(message);
    this.name = "WorkspaceManifestError";
    this.code = code;
  }
}

export interface WorkspaceManifestMutationResult {
  readonly manifest: WorkspaceManifest;
  /** Roots whose composed authority must be recomputed, because the workspace changed shape. */
  readonly affectedRoots: readonly string[];
  /** Roots that left the workspace or were replaced, whose per-root bindings must be dropped. */
  readonly invalidatedRoots: readonly string[];
  /** Standalone workspaces re-materialized for the roots that left, read back from the store. */
  readonly restoredWorkspaceIds: readonly string[];
  /** Released projects left with no workspace of their own — the loss the caller must report. */
  readonly unrestoredProjectPaths: readonly string[];
  /**
   * Content-free error-class names for the restores that threw. Independent of
   * `unrestoredProjectPaths` and NOT index-aligned with it: a restore can leave a project without a
   * workspace without throwing, so the two lists may differ in length. Report both; never zip them.
   */
  readonly restoreFailureClasses: readonly string[];
}

function unavailable(): never {
  throw new WorkspaceManifestError(
    "WORKSPACE_MANIFEST_UNAVAILABLE",
    "Workspace manifest state is unavailable.",
  );
}

export function parseWorkspaceManifestRecord(row: WorkspaceManifestRecordRow): WorkspaceManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.recordJson);
  } catch {
    return unavailable();
  }
  if (!validateWorkspaceManifest(parsed).ok) return unavailable();
  const manifest = parsed as WorkspaceManifest;
  const metadataMatches =
    manifest.workspaceId === row.workspaceId &&
    manifest.schemaVersion === row.schemaVersion &&
    manifest.manifestRef === row.manifestRef &&
    manifest.revision === row.revision &&
    manifest.manifestDigest === row.manifestDigest;
  const rootsMatch = manifest.roots.every(
    (root, index): boolean => row.rootProjects[index]?.rootRef === root.rootRef,
  );
  if (!metadataMatches || !rootsMatch || row.rootProjects.length !== manifest.roots.length) {
    return unavailable();
  }
  return manifest;
}

function requireManifest(store: UiStore, workspaceId: string): WorkspaceManifestRecordRow {
  const row = store.readWorkspaceManifestRecord(workspaceId);
  if (row === undefined) return unavailable();
  return row;
}

function requireMutatingDispatch(dispatch: WorkspaceRootDispatch): void {
  if (dispatch.operationClass !== "mutating") {
    throw new WorkspaceManifestError(
      "WORKSPACE_DISPATCH_INVALID",
      "Workspace mutation requires a mutating root dispatch.",
    );
  }
}

function dispatchMatchesManifest(
  dispatch: WorkspaceRootDispatch,
  manifest: WorkspaceManifest,
): boolean {
  return (
    dispatch.workspaceId === manifest.workspaceId &&
    dispatch.manifestRef === manifest.manifestRef &&
    dispatch.manifestRevision === manifest.revision &&
    dispatch.manifestDigest === manifest.manifestDigest
  );
}

function requireDispatchRoot(
  dispatch: WorkspaceRootDispatch,
  manifest: WorkspaceManifest,
): WorkspaceRootDescriptor {
  const root = manifest.roots.find((candidate): boolean => candidate.rootRef === dispatch.rootRef);
  if (root === undefined) {
    throw new WorkspaceManifestError(
      "WORKSPACE_ROOT_NOT_MEMBER",
      "The selected root is not a workspace member.",
    );
  }
  return root;
}

function revalidateRoot(
  dispatch: WorkspaceRootDispatch,
  root: WorkspaceRootDescriptor,
  row: WorkspaceManifestRecordRow,
): void {
  let inspected: ReturnType<typeof inspectWorkspaceRootIdentity>;
  try {
    inspected = inspectWorkspaceRootIdentity(root.canonicalRoot);
  } catch {
    throw new WorkspaceManifestError(
      "WORKSPACE_ROOT_IDENTITY_CHANGED",
      "Workspace root identity could not be revalidated.",
    );
  }
  if (
    inspected.rootRef !== root.rootRef ||
    inspected.identityDigest !== root.identityDigest ||
    dispatch.rootIdentityDigest !== root.identityDigest ||
    inspected.objectIdentityDigest === undefined ||
    inspected.objectIdentityDigest !==
      row.rootProjects.find((candidate): boolean => candidate.rootRef === root.rootRef)
        ?.objectIdentityDigest
  ) {
    throw new WorkspaceManifestError(
      "WORKSPACE_ROOT_IDENTITY_CHANGED",
      "Workspace root identity changed.",
    );
  }
}

function authorizeDispatch(
  store: UiStore,
  input: unknown,
): { readonly dispatch: WorkspaceRootDispatch; readonly manifest: WorkspaceManifest } {
  if (!validateWorkspaceRootDispatch(input).ok) {
    throw new WorkspaceManifestError(
      "WORKSPACE_DISPATCH_INVALID",
      "Workspace root dispatch is invalid.",
    );
  }
  const dispatch = input as WorkspaceRootDispatch;
  const row = requireManifest(store, dispatch.workspaceId);
  const manifest = parseWorkspaceManifestRecord(row);
  if (!dispatchMatchesManifest(dispatch, manifest)) {
    throw new WorkspaceManifestError(
      "WORKSPACE_DISPATCH_STALE",
      "Workspace root dispatch is stale.",
    );
  }
  revalidateRoot(dispatch, requireDispatchRoot(dispatch, manifest), row);
  return { dispatch, manifest };
}

function projectByPath(store: UiStore, projectPath: string): Project {
  const key = canonicalProjectPathKey(projectPath);
  const project = store.listProjects().find((candidate) => candidate.path === key);
  if (project === undefined) {
    throw new WorkspaceManifestError(
      "WORKSPACE_PROJECT_NOT_FOUND",
      "Workspace project is not registered.",
    );
  }
  return project;
}

function inspectProjectRoot(project: Project): WorkspaceRootDescriptor {
  try {
    return inspectWorkspaceRootDescriptor(project.path, project.name);
  } catch {
    throw new WorkspaceManifestError(
      "WORKSPACE_ROOT_IDENTITY_CHANGED",
      "Workspace project root could not be inspected.",
    );
  }
}

function revisedManifest(
  manifest: WorkspaceManifest,
  roots: readonly WorkspaceRootDescriptor[],
  focusedRootRef: WorkspaceRootRef,
): WorkspaceManifest {
  try {
    return reviseWorkspaceManifest(manifest, roots, focusedRootRef);
  } catch {
    throw new WorkspaceManifestError(
      "WORKSPACE_ROOT_SET_INVALID",
      "Workspace root set is invalid.",
    );
  }
}

function projectMap(row: WorkspaceManifestRecordRow): Map<string, string> {
  return new Map(row.rootProjects.map((root) => [root.rootRef, root.projectPath] as const));
}

function rootProjects(
  roots: readonly WorkspaceRootDescriptor[],
  projects: ReadonlyMap<string, string>,
): readonly WorkspaceManifestRootProject[] {
  return roots.map((root) => {
    const projectPath = projects.get(root.rootRef);
    if (projectPath === undefined) return unavailable();
    return { rootRef: root.rootRef, projectPath };
  });
}

function membershipChanged(before: WorkspaceManifest, after: WorkspaceManifest): boolean {
  const beforeByRef = new Map(before.roots.map((root) => [root.rootRef, root.identityDigest]));
  if (beforeByRef.size !== after.roots.length) return true;
  return after.roots.some((root) => beforeByRef.get(root.rootRef) !== root.identityDigest);
}

/**
 * Changing which roots a workspace contains changes the composed authority of every member, so a
 * membership or identity change recomputes all of them (ADR-0125/0138: composition may only
 * narrow). Reordering roots or moving focus changes no membership and therefore no authority, so
 * it affects nothing — reporting the union unconditionally made a plain focus click recompute and
 * revoke trust across the whole workspace.
 */
function affectedRootPaths(before: WorkspaceManifest, after: WorkspaceManifest): readonly string[] {
  if (!membershipChanged(before, after)) return [];
  return [...new Set([...before.roots, ...after.roots].map((root) => root.canonicalRoot))];
}

/**
 * The roots whose per-root bindings stop being valid: a root that left the workspace, and a root
 * whose filesystem identity was replaced under the same reference (ADR-0147 — root
 * removal/replacement invalidates grants, settings bindings, sessions, and envelopes).
 *
 * Deliberately narrower than `affectedRootPaths`, which names the whole workspace because composed
 * authority changed. Dropping a surviving root's per-root settings because a sibling was removed
 * would destroy state the human never touched. A joining root is absent from `before` and therefore
 * keeps its own bindings — it brings its identity with it.
 */
function invalidatedRootPaths(
  before: WorkspaceManifest,
  after: WorkspaceManifest,
): readonly string[] {
  const afterByRef = new Map(after.roots.map((root) => [root.rootRef, root.identityDigest]));
  return before.roots
    .filter((root) => afterByRef.get(root.rootRef) !== root.identityDigest)
    .map((root) => root.canonicalRoot);
}

function releasedProjectPaths(
  before: WorkspaceManifest,
  after: WorkspaceManifest,
  projects: ReadonlyMap<string, string>,
): readonly string[] {
  const remaining = new Set(after.roots.map((root) => root.rootRef));
  return before.roots
    .filter((root) => !remaining.has(root.rootRef))
    .flatMap((root) => {
      const projectPath = projects.get(root.rootRef);
      return projectPath === undefined ? [] : [projectPath];
    });
}

/**
 * Read back which standalone workspaces actually exist after the commit rather than trusting a flag
 * from the write. A released project with no manifest here stays pre-manifest and fails closed; it
 * is reported separately so the caller can surface the loss instead of leaving it silent (#2620).
 */
function restoreOutcome(
  store: UiStore,
  releasedPaths: readonly string[],
): Pick<WorkspaceManifestMutationResult, "restoredWorkspaceIds" | "unrestoredProjectPaths"> {
  const restoredWorkspaceIds: string[] = [];
  const unrestoredProjectPaths: string[] = [];
  for (const projectPath of releasedPaths) {
    const row = store.findWorkspaceManifestRecordByProject(projectPath);
    if (row === undefined) unrestoredProjectPaths.push(projectPath);
    else restoredWorkspaceIds.push(row.workspaceId);
  }
  return { restoredWorkspaceIds, unrestoredProjectPaths };
}

// The store a revision is written to and the request it belongs to: the roots whose identity the
// write releases are logged under that request's correlation (#4667).
interface ManifestWriteTarget {
  readonly store: UiStore;
  readonly correlationId: string | undefined;
}

function persistRevision(
  { store, correlationId }: ManifestWriteTarget,
  row: WorkspaceManifestRecordRow,
  dispatch: WorkspaceRootDispatch,
  current: WorkspaceManifest,
  next: WorkspaceManifest,
  projects: ReadonlyMap<string, string>,
  absorbedWorkspaceIds: readonly string[] = [],
): WorkspaceManifestMutationResult {
  // KEIKO-0931: second authorizeDispatch call is intentional and load-bearing (TOCTOU close).
  // The caller already ran authorizeDispatch when it prepared the dispatch input; between that
  // check and this commit, the underlying root_identity_digest may have changed on disk. Running
  // it again here just before the store.replaceWorkspaceManifest commit ensures we never persist
  // a revision under a root identity that no longer matches. The return value is deliberately
  // discarded -- authorizeDispatch throws WORKSPACE_ROOT_IDENTITY_CHANGED on mismatch, and the
  // control-flow effect (the throw) is what makes this call load-bearing. Do NOT simplify this
  // call away; that is the exact TOCTOU regression this pattern exists to prevent.
  authorizeDispatch(store, dispatch);
  const released = releasedProjectPaths(current, next, projects);
  const restoreFailureClasses: string[] = [];
  const replaced = store.replaceWorkspaceManifest(
    {
      manifest: next,
      expectedRevision: current.revision,
      absorbedWorkspaceIds,
      rootProjects: rootProjects(next.roots, projects),
      releasedProjectPaths: released,
      onReleasedRestoreFailure: (_projectPath, error): void => {
        restoreFailureClasses.push(contentFreeErrorClass(error));
      },
    },
    correlationId,
  );
  if (!replaced || row.revision !== current.revision) {
    throw new WorkspaceManifestError(
      "WORKSPACE_REVISION_CONFLICT",
      "Workspace manifest changed concurrently.",
    );
  }
  return {
    manifest: next,
    affectedRoots: affectedRootPaths(current, next),
    invalidatedRoots: invalidatedRootPaths(current, next),
    ...restoreOutcome(store, released),
    restoreFailureClasses,
  };
}

export class WorkspaceManifestService {
  private readonly store: UiStore;
  private readonly correlationId: string | undefined;

  public constructor(store: UiStore, correlationId?: string) {
    this.store = store;
    this.correlationId = correlationId;
  }

  private get writeTarget(): ManifestWriteTarget {
    return { store: this.store, correlationId: this.correlationId };
  }

  public list(): readonly WorkspaceManifest[] {
    return this.store
      .listWorkspaceManifestRecords()
      .map((row): WorkspaceManifest => parseWorkspaceManifestRecord(row));
  }

  public get(workspaceId: string): WorkspaceManifest {
    return parseWorkspaceManifestRecord(requireManifest(this.store, workspaceId));
  }

  public binding(workspaceId: string): WorkspaceBindingV2 {
    const manifest = this.get(workspaceId);
    return buildBinding(manifest, manifest.workspaceId);
  }

  public resolveDispatch(input: unknown): WorkspaceRootDescriptor {
    const { dispatch, manifest } = authorizeDispatch(this.store, input);
    return requireDispatchRoot(dispatch, manifest);
  }

  public addRoot(input: unknown, projectPath: string): WorkspaceManifestMutationResult {
    const { dispatch, manifest } = authorizeDispatch(this.store, input);
    requireMutatingDispatch(dispatch);
    if (manifest.roots.length >= WORKSPACE_MANIFEST_MAX_ROOTS) {
      throw new WorkspaceManifestError(
        "WORKSPACE_ROOT_LIMIT_REACHED",
        "Workspace root limit reached.",
      );
    }
    const project = projectByPath(this.store, projectPath);
    const root = inspectProjectRoot(project);
    if (manifest.roots.some((candidate) => candidate.rootRef === root.rootRef)) {
      throw new WorkspaceManifestError(
        "WORKSPACE_ROOT_ALREADY_BOUND",
        "Workspace root is already a member.",
      );
    }
    const owner = this.store.findWorkspaceManifestRecordByProject(project.path);
    const absorbed = owner === undefined ? [] : [parseWorkspaceManifestRecord(owner)];
    if (absorbed.some((candidate) => candidate.roots.length !== 1)) {
      throw new WorkspaceManifestError(
        "WORKSPACE_ROOT_ALREADY_BOUND",
        "Workspace root is already bound to another multi-root workspace.",
      );
    }
    const row = requireManifest(this.store, manifest.workspaceId);
    const projects = projectMap(row);
    projects.set(root.rootRef, project.path);
    const next = revisedManifest(manifest, [...manifest.roots, root], manifest.focusedRootRef);
    return persistRevision(
      this.writeTarget,
      row,
      dispatch,
      manifest,
      next,
      projects,
      absorbed.map((candidate) => candidate.workspaceId),
    );
  }

  public removeRoot(input: unknown, targetRootRef: string): WorkspaceManifestMutationResult {
    const { dispatch, manifest } = authorizeDispatch(this.store, input);
    requireMutatingDispatch(dispatch);
    if (manifest.roots.length === 1) {
      throw new WorkspaceManifestError("WORKSPACE_LAST_ROOT", "A workspace must retain one root.");
    }
    const roots = manifest.roots.filter((root) => root.rootRef !== targetRootRef);
    if (roots.length === manifest.roots.length) {
      throw new WorkspaceManifestError(
        "WORKSPACE_ROOT_NOT_MEMBER",
        "The selected root is not a workspace member.",
      );
    }
    const focused =
      manifest.focusedRootRef === targetRootRef ? roots[0]?.rootRef : manifest.focusedRootRef;
    if (focused === undefined) return unavailable();
    const row = requireManifest(this.store, manifest.workspaceId);
    const next = revisedManifest(manifest, roots, focused);
    return persistRevision(this.writeTarget, row, dispatch, manifest, next, projectMap(row));
  }

  public reorderRoots(
    input: unknown,
    orderedRootRefs: readonly string[],
  ): WorkspaceManifestMutationResult {
    const { dispatch, manifest } = authorizeDispatch(this.store, input);
    requireMutatingDispatch(dispatch);
    const byRef = new Map(manifest.roots.map((root) => [root.rootRef, root] as const));
    const roots = orderedRootRefs.flatMap((rootRef) => {
      const root = byRef.get(rootRef as WorkspaceRootRef);
      return root === undefined ? [] : [root];
    });
    if (
      roots.length !== manifest.roots.length ||
      new Set(orderedRootRefs).size !== manifest.roots.length
    ) {
      throw new WorkspaceManifestError(
        "WORKSPACE_ROOT_SET_INVALID",
        "Workspace root order must name every current root exactly once.",
      );
    }
    const row = requireManifest(this.store, manifest.workspaceId);
    const next = revisedManifest(manifest, roots, manifest.focusedRootRef);
    return persistRevision(this.writeTarget, row, dispatch, manifest, next, projectMap(row));
  }

  public focusRoot(input: unknown, focusedRootRef: string): WorkspaceManifestMutationResult {
    const { dispatch, manifest } = authorizeDispatch(this.store, input);
    requireMutatingDispatch(dispatch);
    if (!manifest.roots.some((root) => root.rootRef === focusedRootRef)) {
      throw new WorkspaceManifestError(
        "WORKSPACE_ROOT_NOT_MEMBER",
        "The selected root is not a workspace member.",
      );
    }
    const row = requireManifest(this.store, manifest.workspaceId);
    const next = revisedManifest(manifest, manifest.roots, focusedRootRef as WorkspaceRootRef);
    return persistRevision(this.writeTarget, row, dispatch, manifest, next, projectMap(row));
  }
}
