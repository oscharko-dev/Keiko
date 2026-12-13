// Durable singleton active task-workspace pointer (Issue #446, Epic #443).
//
// Studio binds exactly ONE active task workspace at a time. The pointer is the durable source of truth
// for "which workspace is active"; the WorkspaceBinding surfaces consume is DERIVED from the referenced
// WorkspaceInstance (see binding.ts), never stored here — so there is no second copy of the root to
// drift. The table is pinned to a single row (id = 'active', CHECK-enforced) over the SAME node:sqlite
// handle as the UI store and the #445 instance store (schema.ts §V8), so the V8 sibling row shares the
// single-writer transaction model.
//
// The pointer is content-free: an opaque workspace id + an opaque actor id + ISO timestamps. No root,
// no branch, no path is persisted here. "Clear active" deletes the row → unbound mode.
//
// Parallel Coding Workbenches (owner decision 2026-12-12): every Workbench slot is an independent
// copy of the one-workspace model, so each slot has its own pointer. Slot 0 is the original row
// above (every surface that is not a Workbench keeps reading it); slots 1..N-1 live in
// `task_workspace_slot_pointer` (schema V95), one row per slot, same columns and cascade.

import type { DatabaseSync } from "node:sqlite";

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
  }) => ActiveWorkspacePointer;
  /** Delete the singleton row → unbound mode. Idempotent. */
  readonly clear: () => void;
  /**
   * Observes every change of the bound workspace: a `set` to another workspace, or a `clear` of a
   * bound pointer. The listener runs synchronously inside the write that changed it, so it is
   * attributed to the one write that committed the change, never to a concurrent one. A re-`set` of
   * the same workspace (unless it `rebinds` it) and a `clear` of an unbound pointer are no change.
   * Returns the unsubscribe.
   */
  readonly onBindingChange: (listener: () => void) => () => void;
}

type PointerWrites = Omit<ActiveWorkspacePointerStore, "onBindingChange">;

const UNOBSERVED = Symbol("unobserved");

/**
 * The one place a pointer reports its binding changes. Every pointer write in the server (lifecycle,
 * Local and folder selection, repair, reconciliation, cleanup) goes through a store built here, so
 * no path can change the binding without its observers hearing it. A pointer row the database
 * removed on its own (its instance deleted, `ON DELETE CASCADE`) is reported at the next read or
 * write of this store, since no write of it committed that change.
 */
function observedPointerStore(writes: PointerWrites): ActiveWorkspacePointerStore {
  const listeners = new Set<() => void>();
  let seen: string | undefined | typeof UNOBSERVED = UNOBSERVED;
  const settle = (current: string | undefined, rebinds = false): void => {
    const previous = seen;
    seen = current;
    if (previous === UNOBSERVED || (previous === current && !rebinds)) return;
    for (const listener of listeners) listener();
  };
  const get = (): ActiveWorkspacePointer | undefined => {
    const pointer = writes.get();
    settle(pointer?.workspaceId);
    return pointer;
  };
  return {
    get,
    set: (input): ActiveWorkspacePointer => {
      get();
      const pointer = writes.set(input);
      settle(pointer.workspaceId, input.rebinds === true);
      return pointer;
    },
    clear: (): void => {
      get();
      writes.clear();
      settle(undefined);
    },
    onBindingChange: (listener): (() => void) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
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
  return observedPointerStore({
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
  if (slot !== 0) {
    if (!Number.isSafeInteger(slot) || slot < 1 || slot > MAX_WORKSPACE_POINTER_SLOT) {
      throw new RangeError("workspace pointer slot out of range");
    }
    return buildSlotPointerStore(db, slot);
  }
  return observedPointerStore({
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
  });
}
