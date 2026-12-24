import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  emitServerDiagnostic,
  serverDiagnosticFromError,
} from "../diagnostics-log.js";
import type { ServerLogSink } from "../observability/index.js";

export const WORKSPACE_SLOT_PLACE_SCHEMA_VERSION = 113;

const STORE_WORKSPACE_PLACES_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "store.workspace-places.recorded",
  category: "setup",
  owner: "keiko-server",
  emitter: "store.workspaceSlotPlaces.logWorkspaceSlotPlaces",
  fields: {
    repositoryCount: { type: "integer", dataClass: "count", required: true },
    worktreePlaceCount: { type: "integer", dataClass: "count", required: true },
    localPlaceCount: { type: "integer", dataClass: "count", required: true },
    unreachableCount: { type: "integer", dataClass: "count", required: true },
    storeSchemaVersion: { type: "integer", dataClass: "safe-version", required: true },
  },
  causal: "none",
  lifecycle: "end",
  analyzerProjection: "capability",
  failureClasses: ["ui-store-migration"],
  proofIds: ["store.workspace-places.recorded.count"],
  releaseImpact: "patch",
});

// V113 (#4931): where each Workbench slot last worked, by repository. The person's own folder is
// bound only when this does not name a worktree, or with their explicit choice (`active-store.ts`).
// An older store kept no such record, so whatever points to a worktree counts for every slot: a
// worktree that exists for the repository, or a run whose workspace is gone, which only happens to
// worktrees and no longer says which repository it was, so then every project counts. A slot that
// works in the folder right now keeps that. Whoever has no worktree and no such run gets no row, so
// the server refuses nothing. A worktree a run made for itself counts like any other: the store does
// not tell them apart, and asking once too often is the safe side.
export const WORKSPACE_SLOT_PLACE_SQL = `CREATE TABLE task_workspace_slot_place (
  slot             INTEGER NOT NULL CHECK (slot BETWEEN 0 AND 15),
  repository_root  TEXT NOT NULL,
  place            TEXT NOT NULL CHECK (place IN ('local', 'worktree')),
  PRIMARY KEY (slot, repository_root)
) STRICT;
WITH RECURSIVE slots(slot) AS (VALUES (0) UNION ALL SELECT slot + 1 FROM slots WHERE slot < 15)
INSERT INTO task_workspace_slot_place (slot, repository_root, place)
  SELECT slots.slot, worked.root, 'worktree' FROM slots CROSS JOIN (
    SELECT repository_root AS root FROM task_workspace_instances
      WHERE execution_location = 'worktree'
    UNION
    SELECT path FROM projects WHERE EXISTS (
      SELECT 1 FROM coding_runtime_snapshots AS run
      WHERE run.workspace_id IS NULL OR (
        run.workspace_id NOT LIKE 'local:%' AND run.workspace_id NOT LIKE 'folder:%'
        AND NOT EXISTS (
          SELECT 1 FROM task_workspace_instances AS kept WHERE kept.workspace_id = run.workspace_id
        )
      )
    )
  ) AS worked;`;

const WORKSPACE_SLOT_LOCAL_SQL = `UPDATE task_workspace_slot_place SET place = 'local' WHERE EXISTS (
  SELECT 1 FROM (
    SELECT 0 AS slot, workspace_id FROM task_workspace_active_pointer
    UNION ALL SELECT slot, workspace_id FROM task_workspace_slot_pointer
  ) AS bound JOIN task_workspace_instances AS instance USING (workspace_id)
  WHERE bound.slot = task_workspace_slot_place.slot
    AND instance.repository_root = task_workspace_slot_place.repository_root
    AND instance.execution_location = 'local'
);`;

// Undefined for a folder that cannot be reached now: only its stored spelling is known then. The
// upgrade goes on without it. The first failure says why, the count on the line says how many.
function reachableRealPath(path: string, correlationId: string | undefined): string | undefined {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if (correlationId !== undefined) reportUnreachable(error, correlationId);
    return undefined;
  }
}

function reportUnreachable(error: unknown, correlationId: string): void {
  emitServerDiagnostic(
    undefined,
    serverDiagnosticFromError({
      correlationId,
      operation: "store.workspace-places.recorded",
      source: "store.workspace-places.real-path",
      error,
      redact: (): string => DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
    }),
  );
}

/** What the first start after an older Keiko recorded; counts only. */
export interface WorkspaceSlotPlacesRecorded {
  /** Joins the line about this upgrade with the reason a folder could not be reached. */
  readonly correlationId: string;
  readonly repositoryCount: number;
  readonly worktreePlaceCount: number;
  readonly localPlaceCount: number;
  /** Folders that could not be reached: only their stored spelling is recorded. */
  readonly unreachableCount: number;
}

function countPlaces(db: DatabaseSync, place: "local" | "worktree"): number {
  const row = db
    .prepare("SELECT count(*) AS places FROM task_workspace_slot_place WHERE place = ?")
    .get(place) as unknown as { readonly places: number };
  return row.places;
}

/**
 * A project keeps the spelling it was registered with (a link, a junction, a short name), while a
 * selection names the real path. The record has to answer for the real one.
 */
export function settleWorkspaceSlotPlaces(db: DatabaseSync): WorkspaceSlotPlacesRecorded {
  const roots = db
    .prepare("SELECT DISTINCT repository_root FROM task_workspace_slot_place")
    .all() as unknown as readonly { readonly repository_root: string }[];
  const copy = db.prepare(`INSERT INTO task_workspace_slot_place (slot, repository_root, place)
    SELECT slot, ?, place FROM task_workspace_slot_place WHERE repository_root = ?
    ON CONFLICT(slot, repository_root) DO NOTHING`);
  const correlationId = randomUUID();
  let unreachableCount = 0;
  for (const { repository_root: stored } of roots) {
    const real = reachableRealPath(stored, unreachableCount === 0 ? correlationId : undefined);
    if (real === undefined) unreachableCount += 1;
    else if (real !== stored) copy.run(real, stored);
  }
  db.exec(WORKSPACE_SLOT_LOCAL_SQL);
  return {
    correlationId,
    repositoryCount: roots.length,
    worktreePlaceCount: countPlaces(db, "worktree"),
    localPlaceCount: countPlaces(db, "local"),
    unreachableCount,
  };
}

/** After the commit: says what an older store led to. A store that pointed to no worktree is silent. */
export function logWorkspaceSlotPlaces(
  { correlationId, ...recorded }: WorkspaceSlotPlacesRecorded,
  activityLog: ServerLogSink | undefined,
): void {
  if (recorded.repositoryCount === 0) return;
  activityLog?.write(
    activityLogEvent(
      STORE_WORKSPACE_PLACES_OPERATION,
      { correlationId },
      { storeSchemaVersion: WORKSPACE_SLOT_PLACE_SCHEMA_VERSION, ...recorded },
    ),
  );
}
