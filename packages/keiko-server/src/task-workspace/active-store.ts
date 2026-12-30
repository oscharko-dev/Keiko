// Durable Workbench workspace selections. Each window's pointer stores a workspace ID, an actor
// ID, and ISO timestamps. The binding is derived from the workspace instance. A run retains its
// own binding at admission. Clearing a selection removes only its pointer row.
//
// Window 0 uses the original singleton row (V8). The other windows have one row each in
// task_workspace_slot_pointer (V95). Both tables use the same SQLite connection as the workspace
// instance store, so a change can update the instance and its selections in one transaction.
//
// Next to the pointer stands where each window last worked, by repository (V113). It outlives the
// pointer and the workspace, so a worktree that is gone is still known here.

import type { DatabaseSync } from "node:sqlite";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { getServerLogger } from "../observability/index.js";
import { afterCommit, withImmediateTransaction } from "../store/transaction.js";
import { presentRepositoryId } from "./canonical-root.js";
import { TaskWorkspaceError } from "./errors.js";

const WORKSPACE_BINDING_OBSERVER_FAILED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "task-workspace.binding-observer.failed",
  owner: "keiko-server",
  category: "diagnostic",
  emitter: "task-workspace/active-store.notifyBindingListener",
  fields: {},
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "timeline",
  failureClasses: ["task-workspace-binding-observer-failed"],
  proofIds: ["task-workspace.binding-observer.failed.line"],
  releaseImpact: "patch",
});

function notifyBindingListener(listener: () => void): void {
  try {
    listener();
  } catch {
    // The change is durable. One failed projection cannot suppress the remaining observers.
    getServerLogger().warn(
      activityLogEvent(
        WORKSPACE_BINDING_OBSERVER_FAILED,
        { correlationId: UNKNOWN_CORRELATION_ID },
        {},
      ),
    );
  }
}

export interface ActiveWorkspacePointer {
  readonly workspaceId: string;
  readonly setBy: string;
  readonly setAt: string;
  readonly updatedAt: string;
}

export interface ActiveWorkspacePointerStore {
  /** The current active pointer, or undefined in unbound mode (no row). */
  readonly get: () => ActiveWorkspacePointer | undefined;
  /** Upsert the singleton row (id pinned to 'active'); returns the persisted pointer. */
  readonly set: (input: {
    readonly workspaceId: string;
    readonly setBy: string;
    readonly atIso: string;
    /**
     * The write binds the same workspace anew (a Local checkout selected on another branch keeps
     * its workspace id): observers hear a change although the id stays. Not persisted.
     */
    readonly rebinds?: boolean;
    /** The person chose their own folder for this window. Only the request that carries it says so. */
    readonly placeChosen?: boolean;
  }) => ActiveWorkspacePointer;
  /**
   * Refuses the person's own folder at `repositoryRoot` as `set` will, before a request gives up
   * anything for it. `set` alone decides.
   */
  readonly assertOwnFolder?: ((repositoryRoot: string, placeChosen: boolean) => void) | undefined;
  /** Delete the singleton row → unbound mode. Idempotent. */
  readonly clear: () => void;
  /** Commits a workspace record and its selection changes together on this store's connection. */
  readonly transaction: <T>(write: () => T) => T;
  /** A shared Local checkout changed branch. Peers must establish a new selection. */
  readonly clearPeerSelections?: ((workspaceId: string) => void) | undefined;
  /**
   * Observes every committed change of the bound workspace: a `set` to another workspace, or a
   * `clear` of a bound pointer. The listener runs synchronously after the write commits. A re-`set` of
   * the same workspace (unless it `rebinds` it) and a `clear` of an unbound pointer are no change.
   * Returns the unsubscribe.
   */
  readonly onBindingChange: (listener: () => void) => () => void;
}

type PointerWrites = Omit<
  ActiveWorkspacePointerStore,
  "onBindingChange" | "transaction" | "assertOwnFolder"
>;

const UNOBSERVED = Symbol("unobserved");

const SQL_WORKSPACE_PLACE = `
SELECT repository_root, execution_location FROM task_workspace_instances WHERE workspace_id = ?`;
const SQL_PLACE_GET = `
SELECT place FROM task_workspace_slot_place WHERE slot = ? AND repository_root = ?`;
const SQL_PLACE_SET = `
INSERT INTO task_workspace_slot_place (slot, repository_root, place) VALUES (?, ?, ?)
ON CONFLICT(slot, repository_root) DO UPDATE SET place = excluded.place`;

interface WorkspacePlaceRow {
  readonly repository_root: string;
  readonly execution_location: "local" | "worktree";
}

// An offline project could only be recorded under its registered spelling during the upgrade.
// A matching alias can require a choice, but can never grant access to the person's own folder.
function lastUsedWorktree(db: DatabaseSync, slot: number, root: string): boolean {
  const exact = db.prepare(SQL_PLACE_GET).get(slot, root);
  if (exact !== undefined) return exact.place === "worktree";
  const aliases = db.prepare(`SELECT projects.path FROM projects
    JOIN task_workspace_slot_place AS saved ON saved.repository_root = projects.path
    WHERE saved.slot = ? AND saved.place = 'worktree'`);
  const candidates = aliases.all(slot);
  if (candidates.length === 0) return false;
  const target = presentRepositoryId(root);
  return (
    target !== undefined &&
    candidates.some(({ path }) => typeof path === "string" && presentRepositoryId(path) === target)
  );
}

/**
 * A window that last worked in a worktree of this repository never moves into the person's own
 * folder without their choice (#4931). Whatever the browser remembers or guesses, every selection
 * passes here. The request can only claim the choice: this stops our own mistakes, not a page that
 * lies about it, which already holds the person's session.
 */
function assertOwnFolder(
  db: DatabaseSync,
  slot: number,
  repositoryRoot: string,
  placeChosen: boolean,
): void {
  if (placeChosen || !lastUsedWorktree(db, slot, repositoryRoot)) return;
  throw new TaskWorkspaceError(
    "PLACE_CHOICE_REQUIRED",
    "This Workbench last worked in a worktree of this repository. Choose where to work.",
  );
}

function admitPlace(
  db: DatabaseSync,
  slot: number,
  workspaceId: string,
  placeChosen: boolean,
): void {
  const row = db.prepare(SQL_WORKSPACE_PLACE).get(workspaceId) as unknown as
    WorkspacePlaceRow | undefined;
  // Without a workspace the pointer's foreign key refuses the write.
  if (row === undefined) return;
  if (row.execution_location === "local")
    assertOwnFolder(db, slot, row.repository_root, placeChosen);
  db.prepare(SQL_PLACE_SET).run(slot, row.repository_root, row.execution_location);
}

interface ObservedBinding {
  readonly get: () => ActiveWorkspacePointer | undefined;
  readonly publish: (before: string | undefined, reboundId?: string) => void;
  readonly onBindingChange: (listener: () => void) => () => void;
}

/** What this store last saw bound, and who hears that it changed. */
function observedBinding(db: DatabaseSync, writes: PointerWrites): ObservedBinding {
  const listeners = new Set<() => void>();
  let seen: string | undefined | typeof UNOBSERVED = UNOBSERVED;
  const settle = (current: string | undefined, rebinds = false): void => {
    const previous = seen;
    seen = current;
    if (previous === UNOBSERVED || (previous === current && !rebinds)) return;
    for (const listener of listeners) notifyBindingListener(listener);
  };
  const get = (): ActiveWorkspacePointer | undefined => {
    const pointer = writes.get();
    if (!db.isTransaction) settle(pointer?.workspaceId);
    return pointer;
  };
  const publish = (before: string | undefined, reboundId?: string): void => {
    afterCommit(db, () => {
      if (seen === UNOBSERVED) seen = before;
      const current = writes.get()?.workspaceId;
      settle(current, reboundId !== undefined && current === reboundId);
    });
  };
  return {
    get,
    publish,
    onBindingChange: (listener): (() => void) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * The one place a pointer reports its binding changes. Every pointer write in the server (lifecycle,
 * Local and folder selection, repair, reconciliation, cleanup) goes through a store built here, so
 * no path can change the binding without its observers hearing it. A pointer row the database
 * removed on its own (its instance deleted, `ON DELETE CASCADE`) is reported at the next read or
 * write of this store, since no write of it committed that change.
 *
 * For the same reason it is the one place that lets a window into the person's own folder.
 */
function observedPointerStore(
  db: DatabaseSync,
  slot: number,
  writes: PointerWrites,
): ActiveWorkspacePointerStore {
  const { get, publish, onBindingChange } = observedBinding(db, writes);
  return {
    clearPeerSelections: transactionalPeerClear(db, writes.clearPeerSelections),
    transaction: (write) => withImmediateTransaction(db, write),
    assertOwnFolder: (repositoryRoot, placeChosen): void => {
      assertOwnFolder(db, slot, repositoryRoot, placeChosen);
    },
    get,
    set: (input): ActiveWorkspacePointer => {
      const before = get()?.workspaceId;
      const pointer = withImmediateTransaction(db, () => {
        admitPlace(db, slot, input.workspaceId, input.placeChosen === true);
        return writes.set(input);
      });
      publish(before, input.rebinds === true ? pointer.workspaceId : undefined);
      return pointer;
    },
    clear: (): void => {
      const before = get()?.workspaceId;
      writes.clear();
      publish(before);
    },
    onBindingChange,
  };
}

function transactionalPeerClear(
  db: DatabaseSync,
  clear: PointerWrites["clearPeerSelections"],
): ActiveWorkspacePointerStore["clearPeerSelections"] {
  if (clear === undefined) return undefined;
  return (workspaceId): void => {
    withImmediateTransaction(db, () => {
      clear(workspaceId);
      afterCommit(db, () => {
        publishWorkspacePointerChanges(db);
      });
    });
  };
}

interface PointerRow {
  readonly workspace_id: string;
  readonly set_by: string;
  readonly set_at: string;
  readonly updated_at: string;
}

const SQL_GET = `SELECT workspace_id, set_by, set_at, updated_at FROM task_workspace_active_pointer WHERE id = 'active'`;
const SQL_CLEAR = `DELETE FROM task_workspace_active_pointer WHERE id = 'active'`;
// `set_at` records when the CURRENT workspace became active, `updated_at` the last touch. On conflict
// the CASE keeps the original `set_at` when the SAME workspace is re-set (an idempotent re-activation
// preserves its "became active" time) and resets it when switching to a DIFFERENT workspace.
const SQL_SET = `
INSERT INTO task_workspace_active_pointer (id, workspace_id, set_by, set_at, updated_at)
VALUES ('active', ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  set_at = CASE
    WHEN task_workspace_active_pointer.workspace_id = excluded.workspace_id
    THEN task_workspace_active_pointer.set_at
    ELSE excluded.set_at
  END,
  workspace_id = excluded.workspace_id,
  set_by = excluded.set_by,
  updated_at = excluded.updated_at
RETURNING workspace_id, set_by, set_at, updated_at
`;

function rowToPointer(row: PointerRow): ActiveWorkspacePointer {
  return {
    workspaceId: row.workspace_id,
    setBy: row.set_by,
    setAt: row.set_at,
    updatedAt: row.updated_at,
  };
}

/** The highest Workbench slot a pointer row may name; pinned by the V95 CHECK constraint. */
export const MAX_WORKSPACE_POINTER_SLOT = 15;

const SQL_SLOT_GET = `SELECT workspace_id, set_by, set_at, updated_at FROM task_workspace_slot_pointer WHERE slot = ?`;
const SQL_SLOT_CLEAR = `DELETE FROM task_workspace_slot_pointer WHERE slot = ?`;
const SQL_CLEAR_PEER_SLOTS = `DELETE FROM task_workspace_slot_pointer WHERE workspace_id = ? AND slot <> ?`;
const pointerStores = new WeakMap<DatabaseSync, Map<number, ActiveWorkspacePointerStore>>();

/** Publishes a binding change that a multi-pointer write has already committed. */
export function publishWorkspacePointerChanges(db: DatabaseSync): void {
  for (const pointer of pointerStores.get(db)?.values() ?? []) pointer.get();
}
const SQL_SLOT_SET = `
INSERT INTO task_workspace_slot_pointer (slot, workspace_id, set_by, set_at, updated_at)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT(slot) DO UPDATE SET
  set_at = CASE
    WHEN task_workspace_slot_pointer.workspace_id = excluded.workspace_id
    THEN task_workspace_slot_pointer.set_at
    ELSE excluded.set_at
  END,
  workspace_id = excluded.workspace_id,
  set_by = excluded.set_by,
  updated_at = excluded.updated_at
RETURNING workspace_id, set_by, set_at, updated_at
`;

function buildSlotPointerStore(db: DatabaseSync, slot: number): ActiveWorkspacePointerStore {
  return observedPointerStore(db, slot, {
    get: (): ActiveWorkspacePointer | undefined => {
      const row = db.prepare(SQL_SLOT_GET).get(slot) as unknown as PointerRow | undefined;
      return row === undefined ? undefined : rowToPointer(row);
    },
    set: (input): ActiveWorkspacePointer => {
      const row = db
        .prepare(SQL_SLOT_SET)
        .get(
          slot,
          input.workspaceId,
          input.setBy,
          input.atIso,
          input.atIso,
        ) as unknown as PointerRow;
      return rowToPointer(row);
    },
    clear: (): void => {
      db.prepare(SQL_SLOT_CLEAR).run(slot);
    },
    clearPeerSelections: (workspaceId): void => {
      db.prepare(`${SQL_CLEAR} AND workspace_id = ?`).run(workspaceId);
      db.prepare(SQL_CLEAR_PEER_SLOTS).run(workspaceId, slot);
    },
  });
}

/**
 * The pointer of one Workbench slot. Slot 0, the default, is the original single active pointer;
 * any other slot must be an integer in 1..{@link MAX_WORKSPACE_POINTER_SLOT}.
 */
export function buildActiveWorkspacePointerStoreOverDatabase(
  db: DatabaseSync,
  slot = 0,
): ActiveWorkspacePointerStore {
  if (!Number.isSafeInteger(slot) || slot < 0 || slot > MAX_WORKSPACE_POINTER_SLOT)
    throw new RangeError("workspace pointer slot out of range");
  const stores = pointerStores.get(db) ?? new Map<number, ActiveWorkspacePointerStore>();
  pointerStores.set(db, stores);
  const existing = stores.get(slot);
  if (existing !== undefined) return existing;
  const store = slot === 0 ? buildPrimaryPointerStore(db) : buildSlotPointerStore(db, slot);
  stores.set(slot, store);
  return store;
}

function buildPrimaryPointerStore(db: DatabaseSync): ActiveWorkspacePointerStore {
  return observedPointerStore(db, 0, {
    get: (): ActiveWorkspacePointer | undefined => {
      const row = db.prepare(SQL_GET).get() as unknown as PointerRow | undefined;
      return row === undefined ? undefined : rowToPointer(row);
    },
    set: (input): ActiveWorkspacePointer => {
      const row = db
        .prepare(SQL_SET)
        .get(input.workspaceId, input.setBy, input.atIso, input.atIso) as unknown as PointerRow;
      return rowToPointer(row);
    },
    clear: (): void => {
      db.prepare(SQL_CLEAR).run();
    },
    clearPeerSelections: (workspaceId): void => {
      db.prepare(SQL_CLEAR_PEER_SLOTS).run(workspaceId, 0);
    },
  });
}

/** Clears matching selections over the project deletion transaction, including retired Workbenches. */
export function detachWorkspaceSelectionsForRepository(
  db: DatabaseSync,
  ownsRepositoryRoot: (repositoryRoot: string) => boolean,
): void {
  const selected = db
    .prepare(
      `
    SELECT workspace_id, repository_root FROM task_workspace_instances
    WHERE workspace_id IN (
      SELECT workspace_id FROM task_workspace_active_pointer WHERE id = 'active'
      UNION SELECT workspace_id FROM task_workspace_slot_pointer
    )
  `,
    )
    .all() as unknown as readonly {
    readonly workspace_id: string;
    readonly repository_root: string;
  }[];
  const clearPrimary = db.prepare(`${SQL_CLEAR} AND workspace_id = ?`);
  const clearSecondary = db.prepare(
    "DELETE FROM task_workspace_slot_pointer WHERE workspace_id = ?",
  );
  for (const { workspace_id, repository_root } of selected) {
    if (!ownsRepositoryRoot(repository_root)) continue;
    clearPrimary.run(workspace_id);
    clearSecondary.run(workspace_id);
  }
}
