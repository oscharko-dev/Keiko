// Issue #2524, ADR-0147 D1/D8/D9 — ordered workspace-manifest persistence over the existing uiDb.
// The authoritative contract is stored as validated JSON while relational root rows preserve the
// project registry reference and make membership/ordering constraints transactional.

import type { DatabaseSync } from "node:sqlite";
import { realpathSync } from "node:fs";
import { validateWorkspaceManifest } from "@oscharko-dev/keiko-contracts/runtime/workspace-manifest";
import { workspaceTrustRootBindingsMatch } from "@oscharko-dev/keiko-contracts/runtime/workspace-trust";
import type { WorkspaceManifest } from "@oscharko-dev/keiko-contracts";
import {
  createSingleRootWorkspaceManifest,
  inspectWorkspaceRootDescriptor,
  reviseWorkspaceManifest,
} from "../workspace-manifest-identity.js";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { ServerLogSink } from "../observability/index.js";
import { inspectWorkspaceRootIdentity } from "../workspace-root-identity.js";
import { projectExists, projectInMultiRootWorkspace, projectLocationUnreadable } from "./errors.js";
import type {
  WorkspaceManifestMutationInput,
  WorkspaceManifestRecordRow,
  WorkspaceManifestRootProject,
} from "./types.js";

interface ManifestRow {
  readonly workspace_id: string;
  readonly schema_version: number;
  readonly manifest_ref: string;
  readonly revision: number;
  readonly manifest_digest: string;
  readonly record_json: string;
  readonly updated_at: number;
}

interface ProjectRow {
  readonly path: string;
  readonly name: string;
}

const SQL_SELECT = `
SELECT workspace_id, schema_version, manifest_ref, revision, manifest_digest, record_json, updated_at
FROM workspace_manifests
`;
const SQL_LIST = `${SQL_SELECT.trim()} ORDER BY workspace_id`;
const SQL_READ = `${SQL_SELECT.trim()} WHERE workspace_id = ?`;
const SQL_FIND_BY_ROOT = `${SQL_SELECT.trim()} WHERE workspace_id = (
  SELECT workspace_id FROM workspace_manifest_roots WHERE root_ref = ?
)`;
const SQL_FIND_BY_PROJECT = `${SQL_SELECT.trim()} WHERE workspace_id = (
  SELECT workspace_id FROM workspace_manifest_roots WHERE project_path = ?
)`;
const SQL_ROOT_IDENTITIES = `
SELECT root_ref, identity_digest, object_identity_digest FROM workspace_manifest_roots
WHERE workspace_id = ?
`;
const SQL_ROOT_PROJECTS = `
SELECT root_ref, project_path, object_identity_digest FROM workspace_manifest_roots
WHERE workspace_id = ? ORDER BY position
`;
const SQL_INSERT_MANIFEST = `
INSERT INTO workspace_manifests (
  workspace_id, schema_version, manifest_ref, revision, manifest_digest,
  focused_root_ref, record_json, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`;
const SQL_INSERT_ROOT = `
INSERT INTO workspace_manifest_roots (
  workspace_id, root_ref, position, project_path, canonical_root, identity_digest,
  object_identity_digest
) VALUES (?, ?, ?, ?, ?, ?, ?)
`;

const SQL_INSERT_ROOT_WITHOUT_IDENTITY = `
INSERT INTO workspace_manifest_roots (
  workspace_id, root_ref, position, project_path, canonical_root, identity_digest
) VALUES (?, ?, ?, ?, ?, ?)
`;

const MAX_WORKSPACE_IDENTITY_ATTEMPTS = 8;

function rootProjects(
  db: DatabaseSync,
  workspaceId: string,
): readonly WorkspaceManifestRootProject[] {
  const rows = db.prepare(SQL_ROOT_PROJECTS).all(workspaceId) as unknown as readonly {
    readonly root_ref: string;
    readonly project_path: string;
    readonly object_identity_digest: string | null;
  }[];
  return rows.map((row) => ({
    rootRef: row.root_ref,
    projectPath: row.project_path,
    objectIdentityDigest: row.object_identity_digest,
  }));
}

interface StoredRootIdentity {
  readonly identityDigest: string;
  readonly objectIdentityDigest: string | null;
}

function rootIdentities(
  db: DatabaseSync,
  workspaceId: string,
): ReadonlyMap<string, StoredRootIdentity> {
  const rows = db.prepare(SQL_ROOT_IDENTITIES).all(workspaceId) as unknown as readonly {
    readonly root_ref: string;
    readonly identity_digest: string;
    readonly object_identity_digest: string | null;
  }[];
  return new Map(
    rows.map((row) => [
      row.root_ref,
      {
        identityDigest: row.identity_digest,
        objectIdentityDigest: row.object_identity_digest,
      },
    ]),
  );
}

/**
 * Trust is invalidated only where the workspace actually changed shape: a root that left, a root
 * that joined, or a root whose filesystem identity was replaced under the same reference. A
 * mutation that merely reorders roots or moves focus changes no authority and must preserve every
 * grant — invalidating the union of previous and next members revoked trust on every root for a
 * plain focus click, which made persisted trust (#2521) unobservable in practice.
 */
function trustRootBinding(
  rootRef: string,
  identity: StoredRootIdentity | undefined,
):
  | {
      readonly rootRef: string;
      readonly rootIdentityDigest: string;
      readonly rootIdentityProvenanceDigest: string | null;
    }
  | undefined {
  return identity === undefined
    ? undefined
    : {
        rootRef,
        rootIdentityDigest: identity.identityDigest,
        rootIdentityProvenanceDigest: identity.objectIdentityDigest,
      };
}

export function invalidatedRootRefs(
  previous: ReadonlyMap<string, StoredRootIdentity>,
  next: ReadonlyMap<string, StoredRootIdentity>,
): ReadonlySet<string> {
  const invalidated = new Set<string>();
  for (const rootRef of new Set([...previous.keys(), ...next.keys()])) {
    if (
      !workspaceTrustRootBindingsMatch(
        trustRootBinding(rootRef, previous.get(rootRef)),
        trustRootBinding(rootRef, next.get(rootRef)),
      )
    ) {
      invalidated.add(rootRef);
    }
  }
  return invalidated;
}

function rowToRecord(db: DatabaseSync, row: ManifestRow): WorkspaceManifestRecordRow {
  return {
    workspaceId: row.workspace_id,
    schemaVersion: row.schema_version,
    manifestRef: row.manifest_ref,
    revision: row.revision,
    manifestDigest: row.manifest_digest,
    recordJson: row.record_json,
    updatedAt: row.updated_at,
    rootProjects: rootProjects(db, row.workspace_id),
  };
}

function rowBySql(
  db: DatabaseSync,
  sql: string,
  value: string,
): WorkspaceManifestRecordRow | undefined {
  const row = db.prepare(sql).get(value) as unknown as ManifestRow | undefined;
  return row === undefined ? undefined : rowToRecord(db, row);
}

export function listWorkspaceManifestRecords(
  db: DatabaseSync,
): readonly WorkspaceManifestRecordRow[] {
  const rows = db.prepare(SQL_LIST).all() as unknown as readonly ManifestRow[];
  return rows.map((row) => rowToRecord(db, row));
}

export function readWorkspaceManifestRecord(
  db: DatabaseSync,
  workspaceId: string,
): WorkspaceManifestRecordRow | undefined {
  return rowBySql(db, SQL_READ, workspaceId);
}

export function findWorkspaceManifestRecordByRoot(
  db: DatabaseSync,
  rootRef: string,
): WorkspaceManifestRecordRow | undefined {
  return rowBySql(db, SQL_FIND_BY_ROOT, rootRef);
}

export function findWorkspaceManifestRecordByProject(
  db: DatabaseSync,
  projectPath: string,
): WorkspaceManifestRecordRow | undefined {
  return rowBySql(db, SQL_FIND_BY_PROJECT, projectPath);
}

// The V15 backfill runs before V17 adds the object-identity column, so a store upgraded from a
// schema below 15 registers its roots without it; V17 then binds the identities it can prove.
function rootsTableHasObjectIdentity(db: DatabaseSync): boolean {
  const columns = db
    .prepare("PRAGMA table_info(workspace_manifest_roots)")
    .all() as unknown as readonly {
    readonly name: string;
  }[];
  return columns.some((column) => column.name === "object_identity_digest");
}

function insertRootRows(
  db: DatabaseSync,
  manifest: WorkspaceManifest,
  projects: ReadonlyMap<string, string>,
): void {
  const withIdentity = rootsTableHasObjectIdentity(db);
  const insert = db.prepare(withIdentity ? SQL_INSERT_ROOT : SQL_INSERT_ROOT_WITHOUT_IDENTITY);
  manifest.roots.forEach((root, position) => {
    const projectPath = projects.get(root.rootRef);
    if (projectPath === undefined) throw new Error("WORKSPACE_ROOT_PROJECT_MISSING");
    const inspected = inspectWorkspaceRootIdentity(root.canonicalRoot);
    if (inspected.rootRef !== root.rootRef || inspected.identityDigest !== root.identityDigest) {
      throw new Error("WORKSPACE_ROOT_IDENTITY_CHANGED");
    }
    const values = [
      manifest.workspaceId,
      root.rootRef,
      position,
      projectPath,
      root.canonicalRoot,
      root.identityDigest,
    ];
    if (!withIdentity) {
      insert.run(...values);
      return;
    }
    releaseStaleObjectIdentity(db, inspected.objectIdentityDigest, root.rootRef);
    insert.run(...values, inspected.objectIdentityDigest ?? null);
  });
}

interface LegacyRootIdentityRow {
  readonly root_ref: string;
  readonly canonical_root: string;
  readonly identity_digest: string;
}

function liveObjectIdentity(row: LegacyRootIdentityRow): string | undefined {
  try {
    const live = inspectWorkspaceRootIdentity(row.canonical_root);
    if (live.rootRef !== row.root_ref || live.identityDigest !== row.identity_digest) {
      return undefined;
    }
    return live.objectIdentityDigest;
  } catch {
    return undefined;
  }
}

/**
 * Errors that prove the holder's recorded path no longer names a directory: it is gone, a path
 * component stopped being a directory, it turned into a link, or it is no longer a directory.
 */
const HOLDER_GONE_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"]);
const HOLDER_REPLACED_MESSAGES: ReadonlySet<string> = new Set([
  "WORKSPACE_ROOT_ALIAS_DENIED",
  "WORKSPACE_ROOT_INVALID",
]);

export function holderPathNoLongerNamesObject(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return (
    (code !== undefined && HOLDER_GONE_CODES.has(code)) ||
    HOLDER_REPLACED_MESSAGES.has(error.message)
  );
}

const ACCESS_DENIED_CODES: ReadonlySet<string> = new Set(["EACCES", "EPERM"]);

function unreadableHolderCause(error: unknown): "permission-denied" | "read-failed" {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  return code !== undefined && ACCESS_DENIED_CODES.has(code) ? "permission-denied" : "read-failed";
}

/**
 * The object the holder's recorded path names now, or `undefined` when the path provably names no
 * such object any more. A read that fails for any other reason (no permission, an offline volume, an
 * I/O error) proves nothing, so the holder keeps its identity and the registration is refused as a
 * conflict rather than taking an identity that may still be held (#4666).
 */
function provenHolderIdentity(row: LegacyRootIdentityRow): string | undefined {
  let live: ReturnType<typeof inspectWorkspaceRootIdentity>;
  try {
    live = inspectWorkspaceRootIdentity(row.canonical_root);
  } catch (error) {
    if (holderPathNoLongerNamesObject(error)) return undefined;
    // The read proved nothing, so the registration stays refused; the closed cause is kept so the
    // person and the log learn why instead of reading "already registered".
    throw projectLocationUnreadable(unreadableHolderCause(error));
  }
  // The mode and owner inside `identityDigest` change under a plain chmod/chown of a directory that
  // is still there, so only the canonical root and the object identity decide loss: a permission
  // change must never let another path (a bind-mounted alias) take the holder's identity.
  if (live.rootRef !== row.root_ref) return undefined;
  return live.objectIdentityDigest;
}

/**
 * A folder that moved on disk is still the filesystem object its old registration recorded, and at
 * most one registered root may hold an object identity. The old registration's path no longer names
 * that object, so its record is stale: it keeps the project but loses the object identity (NULL is
 * the fail-closed "no durable identity" state), and the root at the new location takes it. A holder
 * whose directory still is that very object is a second registration of one directory and stays
 * refused as a conflict, never as a raw database error.
 */
export function releaseStaleObjectIdentity(
  db: DatabaseSync,
  objectIdentityDigest: string | undefined,
  rootRef: string,
  liveIdentity: (row: LegacyRootIdentityRow) => string | undefined = provenHolderIdentity,
): void {
  if (objectIdentityDigest === undefined) return;
  const holder = db
    .prepare(
      `SELECT root_ref, canonical_root, identity_digest FROM workspace_manifest_roots
       WHERE object_identity_digest = ? AND root_ref <> ?`,
    )
    .get(objectIdentityDigest, rootRef) as unknown as LegacyRootIdentityRow | undefined;
  if (holder === undefined) return;
  if (liveIdentity(holder) === objectIdentityDigest) throw projectExists();
  db.prepare(
    "UPDATE workspace_manifest_roots SET object_identity_digest = NULL WHERE root_ref = ?",
  ).run(holder.root_ref);
  releasedRootRefs.push(holder.root_ref);
}

// Roots whose identity a registration released inside the open transaction. The store is
// synchronous, so one transaction runs at a time; its caller takes the list after the commit (to log
// what really happened) or after the rollback (to forget what did not).
const releasedRootRefs: string[] = [];

export function takeReleasedObjectIdentityRoots(): readonly string[] {
  return releasedRootRefs.splice(0);
}

/**
 * One part of a write in its own savepoint, with the release record kept in step with the rows: a
 * rolled-back part also undid the identities it released, so they are forgotten with it, while what
 * earlier parts released stays to be logged once the write commits (#4667). `open` returns the mark
 * `rollBack` returns the record to.
 */
export function openReleaseSavepoint(db: DatabaseSync): number {
  db.exec("SAVEPOINT keiko_release_scope");
  return releasedRootRefs.length;
}

export function closeReleaseSavepoint(db: DatabaseSync): void {
  db.exec("RELEASE keiko_release_scope");
}

export function rollBackReleaseSavepoint(db: DatabaseSync, mark: number): void {
  db.exec("ROLLBACK TO keiko_release_scope");
  db.exec("RELEASE keiko_release_scope");
  releasedRootRefs.length = mark;
}

export function migrateWorkspaceRootObjectIdentities(db: DatabaseSync): void {
  const rows = db
    .prepare("SELECT root_ref, canonical_root, identity_digest FROM workspace_manifest_roots")
    .all() as unknown as readonly LegacyRootIdentityRow[];
  const candidates = rows
    .map((row) => ({ row, digest: liveObjectIdentity(row) }))
    .filter(
      (candidate): candidate is { readonly row: LegacyRootIdentityRow; readonly digest: string } =>
        candidate.digest !== undefined,
    );
  const counts = new Map<string, number>();
  for (const candidate of candidates) {
    counts.set(candidate.digest, (counts.get(candidate.digest) ?? 0) + 1);
  }
  const update = db.prepare(
    "UPDATE workspace_manifest_roots SET object_identity_digest = ? WHERE root_ref = ?",
  );
  for (const candidate of candidates) {
    if (counts.get(candidate.digest) === 1) update.run(candidate.digest, candidate.row.root_ref);
  }
  db.prepare("DELETE FROM workspace_trust_records").run();
}

function insertManifest(
  db: DatabaseSync,
  manifest: WorkspaceManifest,
  projects: readonly WorkspaceManifestRootProject[],
  now: number,
): void {
  db.prepare(SQL_INSERT_MANIFEST).run(
    manifest.workspaceId,
    manifest.schemaVersion,
    manifest.manifestRef,
    manifest.revision,
    manifest.manifestDigest,
    manifest.focusedRootRef,
    JSON.stringify(manifest),
    now,
  );
  insertRootRows(
    db,
    manifest,
    new Map(projects.map((root) => [root.rootRef, root.projectPath] as const)),
  );
}

/**
 * The first workspace identity for this root that no live workspace already holds. A workspace
 * keeps the identity derived from its founding root even after that root leaves, so restoring a
 * departed founding root collides with its own former workspace — and a swallowed UNIQUE violation
 * would orphan exactly the root the restore exists to rescue (#2620). Discriminator 0 reproduces
 * the original digest byte for byte, so project creation and the D9 migration are unchanged.
 */
function freeWorkspaceManifest(
  db: DatabaseSync,
  projectPath: string,
  projectName: string,
): WorkspaceManifest {
  for (let discriminator = 0; discriminator < MAX_WORKSPACE_IDENTITY_ATTEMPTS; discriminator += 1) {
    const manifest = createSingleRootWorkspaceManifest(projectPath, projectName, discriminator);
    if (readWorkspaceManifestRecord(db, manifest.workspaceId) === undefined) return manifest;
  }
  throw new Error("WORKSPACE_IDENTITY_UNAVAILABLE");
}

export function ensureProjectWorkspaceManifest(
  db: DatabaseSync,
  projectPath: string,
  projectName: string,
  now: number,
): void {
  if (findWorkspaceManifestRecordByProject(db, projectPath) !== undefined) return;
  // Propagate a manifest-creation failure so the enclosing
  // createProjectRecord transaction (store/db.ts) rolls back instead of
  // committing a project row with no workspace manifest — the paired-write
  // invariant every downstream lookup assumes. AGENTS.md §7: do not swallow
  // errors on trust-boundary paths.
  const manifest = freeWorkspaceManifest(db, projectPath, projectName);
  const root = manifest.roots[0];
  if (root === undefined) throw new Error("WORKSPACE_MANIFEST_ROOT_MISSING");
  // `root.rootRef` is a pure function of the OS-canonicalized path (#2615): on a case-insensitive
  // filesystem, two spellings of the same directory resolve to the same rootRef even though
  // `freeWorkspaceManifest` just minted a fresh, unused workspaceId for this project path.
  // Returning here without inserting would finish successfully while leaving this project paired
  // with no manifest at all — exactly the invariant violation the comment above exists to prevent.
  // Throwing instead rolls the transaction back and gives the caller a typed 409 to act on.
  if (findWorkspaceManifestRecordByRoot(db, root.rootRef) !== undefined) throw projectExists();
  insertManifest(db, manifest, [{ rootRef: root.rootRef, projectPath }], now);
}

function storedManifest(record: WorkspaceManifestRecordRow): WorkspaceManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(record.recordJson);
  } catch {
    throw new Error("WORKSPACE_MANIFEST_INVALID");
  }
  if (!validateWorkspaceManifest(parsed).ok) throw new Error("WORKSPACE_MANIFEST_INVALID");
  const manifest = parsed as WorkspaceManifest;
  if (
    manifest.workspaceId !== record.workspaceId ||
    manifest.schemaVersion !== record.schemaVersion ||
    manifest.manifestRef !== record.manifestRef ||
    manifest.revision !== record.revision ||
    manifest.manifestDigest !== record.manifestDigest ||
    manifest.roots.length !== record.rootProjects.length ||
    manifest.roots.some(
      (root, index): boolean => root.rootRef !== record.rootProjects[index]?.rootRef,
    )
  ) {
    throw new Error("WORKSPACE_MANIFEST_INVALID");
  }
  return manifest;
}

function assertReconnectRootAvailable(
  db: DatabaseSync,
  rootRef: string,
  workspaceId: string,
): void {
  const owner = findWorkspaceManifestRecordByRoot(db, rootRef);
  if (owner !== undefined && owner.workspaceId !== workspaceId) throw projectExists();
}

/**
 * An explicit reconnect accepts the filesystem object currently occupying a registered
 * single-root project's path. It never rewrites a multi-root workspace, and replacement always
 * revokes the former root's trust before the refreshed identity becomes dispatchable.
 */
export function reconnectProjectWorkspaceManifest(
  db: DatabaseSync,
  projectPath: string,
  projectName: string,
  now: number,
): void {
  const record = findWorkspaceManifestRecordByProject(db, projectPath);
  if (record === undefined) {
    ensureProjectWorkspaceManifest(db, projectPath, projectName, now);
    return;
  }
  if (record.rootProjects.length !== 1) return;
  const manifest = storedManifest(record);
  const previousRoot = manifest.roots[0];
  const projectRoot = record.rootProjects[0];
  if (previousRoot === undefined || projectRoot?.projectPath !== projectPath) {
    throw new Error("WORKSPACE_MANIFEST_INVALID");
  }
  const canonicalPath = realpathSync.native(projectPath);
  const inspected = inspectWorkspaceRootIdentity(canonicalPath);
  if (
    inspected.rootRef === previousRoot.rootRef &&
    inspected.identityDigest === previousRoot.identityDigest &&
    inspected.objectIdentityDigest === (projectRoot.objectIdentityDigest ?? undefined)
  ) {
    return;
  }
  assertReconnectRootAvailable(db, inspected.rootRef, record.workspaceId);
  const refreshedRoot = inspectWorkspaceRootDescriptor(canonicalPath, projectName);
  const refreshed = reviseWorkspaceManifest(manifest, [refreshedRoot], refreshedRoot.rootRef);
  updateTargetManifest(
    db,
    {
      manifest: refreshed,
      expectedRevision: manifest.revision,
      absorbedWorkspaceIds: [],
      rootProjects: [{ rootRef: refreshedRoot.rootRef, projectPath }],
      releasedProjectPaths: [],
    },
    now,
  );
  db.prepare("DELETE FROM workspace_trust_records WHERE root_ref = ?").run(previousRoot.rootRef);
}

export function migrateLegacyProjectManifests(db: DatabaseSync): void {
  // KEIKO-0803: `LIMIT 1` is deliberate per ADR-0147 D9. The V15 migration backfills a workspace
  // manifest only for the SINGLE most-recently-opened legacy project row so a large store does
  // not do bulk-schema work at startup. Every other pre-existing project intentionally stays
  // pre-manifest and is served by the governed WORKSPACE_STATE_UNAVAILABLE fallback downstream --
  // it is NOT backfilled here, and the ORDER BY / LIMIT 1 shape is the migration behavior, not
  // just documentation. Do NOT widen the LIMIT or drop the ORDER BY without amending ADR-0147.
  const projects = db
    .prepare("SELECT path, name FROM projects ORDER BY last_opened_at DESC, path LIMIT 1")
    .all() as unknown as readonly ProjectRow[];
  for (const project of projects) {
    // Per-row tolerance is the migration's own invariant, deliberately narrower than the
    // fail-closed `createProjectRecord` path: a legacy project row whose directory no longer
    // exists on disk must not brick the forward-only schema upgrade for the whole store. The
    // skipped project simply stays pre-manifest, which downstream code already handles (#2613).
    // A savepoint keeps a failed row from leaving a manifest written without its root rows.
    db.exec("SAVEPOINT keiko_legacy_manifest_backfill");
    try {
      ensureProjectWorkspaceManifest(db, project.path, project.name, 0);
      db.exec("RELEASE keiko_legacy_manifest_backfill");
    } catch {
      db.exec("ROLLBACK TO keiko_legacy_manifest_backfill");
      db.exec("RELEASE keiko_legacy_manifest_backfill");
    }
  }
  const count = db.prepare("SELECT COUNT(*) AS count FROM workspace_manifests").get() as {
    readonly count?: number;
  };
  if ((count.count ?? 0) > 0) {
    db.prepare("DELETE FROM workspace_trust_records").run();
  }
}

const STORE_WORKSPACE_MANIFEST_REPAIR_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "store.workspace-manifest.repaired",
  category: "setup",
  owner: "keiko-server",
  emitter: "store.workspaceManifests.repairOrphanWorkspaceManifests",
  fields: {
    removedCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "none",
  lifecycle: "end",
  analyzerProjection: "capability",
  failureClasses: ["ui-store-migration"],
  proofIds: ["store.workspace-manifest.repaired.count"],
  releaseImpact: "patch",
});

/**
 * A manifest that has no root rows serves nothing and makes every workspace read as unavailable. An
 * upgrade from a schema below 15 used to leave one behind (the backfill wrote the manifest, then its
 * root insert failed); a store that already took that upgrade is repaired here on open. Idempotent.
 * A repair that removed anything says how many manifests it removed (#4667).
 */
export function repairOrphanWorkspaceManifests(
  db: DatabaseSync,
  activityLog?: ServerLogSink,
): void {
  const removed = db
    .prepare(
      `DELETE FROM workspace_manifests WHERE NOT EXISTS (
         SELECT 1 FROM workspace_manifest_roots r
         WHERE r.workspace_id = workspace_manifests.workspace_id)`,
    )
    .run();
  const removedCount = Number(removed.changes);
  if (removedCount === 0) return;
  activityLog?.write(
    activityLogEvent(STORE_WORKSPACE_MANIFEST_REPAIR_OPERATION, {}, { removedCount }),
  );
}

/**
 * The inverse of absorption. `addRoot` deletes the single-root manifest a joining root arrived
 * with, so a later removal used to leave that project registered with no workspace of its own —
 * permanently orphaned and undispatchable (#2620). Restoring it here, inside the membership
 * transaction, is what makes the round trip lossless.
 *
 * Restoration returns membership only, never authority: the departed root's trust row is deleted in
 * this same commit, and the manifest is minted fresh from live filesystem identity at revision 1,
 * so no grant, order, or focus from the multi-root era survives (ADR-0147 D8, ADR-0155).
 */
function restoreReleasedProjects(
  db: DatabaseSync,
  input: WorkspaceManifestMutationInput,
  now: number,
): void {
  const read = db.prepare("SELECT path, name FROM projects WHERE path = ?");
  for (const projectPath of input.releasedProjectPaths) {
    // A savepoint keeps a failed restore from committing a half-written manifest (the row inserted
    // without its root rows), or an identity release it made, while leaving the membership change
    // itself intact. The same per-row tolerance the D9 migration documents: a root whose directory
    // no longer exists cannot be re-inspected, and a root that is already gone from disk must stay
    // removable. That project then stays pre-manifest, which downstream code already fails closed
    // on (#2613). The failure is not swallowed — it is handed to the caller's sink, which turns it
    // into a redacted operator diagnostic carrying the reason, not just a count.
    const mark = openReleaseSavepoint(db);
    try {
      const project = read.get(projectPath) as unknown as ProjectRow | undefined;
      if (project !== undefined) {
        ensureProjectWorkspaceManifest(db, project.path, project.name, now);
      }
      closeReleaseSavepoint(db);
    } catch (error) {
      rollBackReleaseSavepoint(db, mark);
      input.onReleasedRestoreFailure?.(projectPath, error);
    }
  }
}

function absorbedWorkspaceIsValid(
  db: DatabaseSync,
  workspaceId: string,
  nextRootRefs: ReadonlySet<string>,
): boolean {
  const roots = rootProjects(db, workspaceId);
  return roots.length === 1 && nextRootRefs.has(roots[0]?.rootRef ?? "");
}

function updateTargetManifest(
  db: DatabaseSync,
  input: WorkspaceManifestMutationInput,
  now: number,
): void {
  db.prepare("DELETE FROM workspace_manifest_roots WHERE workspace_id = ?").run(
    input.manifest.workspaceId,
  );
  const info = db
    .prepare(
      `UPDATE workspace_manifests SET revision = ?, manifest_digest = ?, focused_root_ref = ?,
       record_json = ?, updated_at = ? WHERE workspace_id = ? AND revision = ?`,
    )
    .run(
      input.manifest.revision,
      input.manifest.manifestDigest,
      input.manifest.focusedRootRef,
      JSON.stringify(input.manifest),
      now,
      input.manifest.workspaceId,
      input.expectedRevision,
    );
  if (info.changes !== 1) throw new Error("WORKSPACE_REVISION_CONFLICT");
  insertRootRows(
    db,
    input.manifest,
    new Map(input.rootProjects.map((root) => [root.rootRef, root.projectPath] as const)),
  );
}

export function replaceWorkspaceManifest(
  db: DatabaseSync,
  input: WorkspaceManifestMutationInput,
  now: number,
): boolean {
  if (!validateWorkspaceManifest(input.manifest).ok) return false;
  const nextRootRefs = new Set(input.manifest.roots.map((root) => root.rootRef));
  if (
    input.absorbedWorkspaceIds.some(
      (workspaceId) => !absorbedWorkspaceIsValid(db, workspaceId, nextRootRefs),
    )
  ) {
    return false;
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    // Read before the absorbed manifests are dropped and before the target is rewritten, so this
    // is the pre-mutation membership. Roots arriving from an absorbed workspace are absent here
    // and therefore invalidate, which is the fail-closed outcome for a root joining a workspace.
    const previousIdentities = rootIdentities(db, input.manifest.workspaceId);
    for (const workspaceId of input.absorbedWorkspaceIds) {
      db.prepare("DELETE FROM workspace_manifests WHERE workspace_id = ?").run(workspaceId);
    }
    updateTargetManifest(db, input, now);
    // `insertRootRows` already performed the fail-closed live inspection. Compare the identities
    // that transaction actually persisted instead of probing the filesystem a second time.
    const nextIdentities = rootIdentities(db, input.manifest.workspaceId);
    const removeTrust = db.prepare("DELETE FROM workspace_trust_records WHERE root_ref = ?");
    for (const rootRef of invalidatedRootRefs(previousIdentities, nextIdentities)) {
      removeTrust.run(rootRef);
    }
    // After the trust rows are gone, so a restored workspace can never carry a grant forward.
    restoreReleasedProjects(db, input, now);
    db.exec("COMMIT");
    return true;
  } catch (error) {
    db.exec("ROLLBACK");
    if (error instanceof Error && error.message === "WORKSPACE_REVISION_CONFLICT") return false;
    throw error;
  }
}

export function workspaceManifestRootCountForProject(
  db: DatabaseSync,
  projectPath: string,
): number | undefined {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM workspace_manifest_roots WHERE workspace_id =
       (SELECT workspace_id FROM workspace_manifest_roots WHERE project_path = ?)`,
    )
    .get(projectPath) as { readonly count?: number } | undefined;
  return typeof row?.count === "number" ? row.count : undefined;
}

export function deleteSingletonWorkspaceManifestForProject(
  db: DatabaseSync,
  projectPath: string,
): void {
  const membership = db
    .prepare("SELECT workspace_id, root_ref FROM workspace_manifest_roots WHERE project_path = ?")
    .get(projectPath) as { readonly workspace_id?: string; readonly root_ref?: string } | undefined;
  if (membership?.workspace_id === undefined || membership.root_ref === undefined) return;
  // Re-verify the singleton invariant HERE, inside the enclosing write lock,
  // rather than trusting the caller's pre-transaction guard alone. Between
  // the caller's rootCount check and BEGIN IMMEDIATE another connection can
  // add a root to the workspace; without this second check the cascade below
  // would then also delete siblings that never belonged to `projectPath`
  // (CR #3640066698 — legitimate TOCTOU window). It refuses with the caller's own typed refusal, so
  // the request ends in the same answer as the pre-check, never an opaque 500.
  const rootCount = db
    .prepare("SELECT COUNT(*) AS count FROM workspace_manifest_roots WHERE workspace_id = ?")
    .get(membership.workspace_id) as { readonly count?: number } | undefined;
  if ((rootCount?.count ?? 0) > 1) {
    throw projectInMultiRootWorkspace();
  }
  db.prepare("DELETE FROM workspace_trust_records WHERE root_ref = ?").run(membership.root_ref);
  db.prepare("DELETE FROM workspace_manifests WHERE workspace_id = ?").run(membership.workspace_id);
}
