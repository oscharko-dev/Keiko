// A corrected fact stays in the vault as history, linked by `supersedes` edges from each older
// record to the one that replaced it (#4223). Deleting a record removes its edges with it (ON DELETE
// CASCADE), which would cut the surviving earlier values of a fact off from its newer ones: a later
// forget of the newest value could no longer reach them. Every delete therefore links each surviving
// predecessor to each surviving successor first, inside the same transaction, walking through every
// other record that transaction deletes. A forget by id, a sweep, retention and maintenance all
// delete through here, so none of them can split one fact into two. A lineage never crosses a
// scope: the walk only steps through and links records of the deleted record's own scope, so a
// record behind a foreign-scope link stays out of reach of a later forget (ADR-0146).

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { MemoryEdgeId, MemoryId } from "@oscharko-dev/keiko-contracts/memory";
import type { MemoryContentCipher } from "./cipher.js";
import { insertEdgeRow } from "./edges.js";
import { cachedPrepare } from "./statements.js";

const BRIDGE_PROVENANCE = "history kept after a delete";
// The scope columns are stored in clear, so the walk reads them without opening a sealed body: a
// damaged neighbour row can never block the person's forget.
const SCOPE_BY_ID_SQL = "SELECT scope_kind, scope_coordinate FROM memories WHERE id = ?";

// The endpoints and kind of an edge are stored in clear as well: the walk never opens an edge's
// sealed provenance, so a damaged edge can never block a forget either.
const EARLIER_SQL =
  "SELECT from_memory_id AS id FROM memory_edges WHERE to_memory_id = ? AND kind = 'supersedes' ORDER BY created_at ASC";
const LATER_SQL =
  "SELECT to_memory_id AS id FROM memory_edges WHERE from_memory_id = ? AND kind = 'supersedes' ORDER BY created_at ASC";

interface EndpointRow {
  readonly id: string;
}

interface ScopeRow {
  readonly scope_kind: string;
  readonly scope_coordinate: string;
}

type Direction = "earlier" | "later";

function neighbours(db: DatabaseSync, id: MemoryId, direction: Direction): readonly MemoryId[] {
  const rows = cachedPrepare(db, direction === "earlier" ? EARLIER_SQL : LATER_SQL).all(
    id,
  ) as unknown as readonly EndpointRow[];
  return rows.map((row) => row.id as MemoryId);
}

interface Walk {
  readonly db: DatabaseSync;
  readonly deleting: ReadonlySet<MemoryId>;
  /** Scope coordinate of each record read, so a lineage is checked once per record. */
  readonly scopes: Map<MemoryId, string | undefined>;
  readonly later: Map<MemoryId, readonly MemoryId[]>;
}

function scopeOf(walk: Walk, id: MemoryId): string | undefined {
  if (!walk.scopes.has(id)) {
    const row = cachedPrepare(walk.db, SCOPE_BY_ID_SQL).get(id) as unknown as ScopeRow | undefined;
    walk.scopes.set(
      id,
      row === undefined ? undefined : `${row.scope_kind}\u0000${row.scope_coordinate}`,
    );
  }
  return walk.scopes.get(id);
}

// A bridge begins at a surviving predecessor adjacent to a removed row. A fully deleted chain
// has no such boundary, so it only needs one incoming-edge read per row.
function survivingStarts(walk: Walk): ReadonlyMap<MemoryId, MemoryId[]> {
  const starts = new Map<MemoryId, MemoryId[]>();
  for (const id of walk.deleting) {
    for (const before of neighbours(walk.db, id, "earlier")) {
      if (walk.deleting.has(before) || scopeOf(walk, before) !== scopeOf(walk, id)) continue;
      const adjacent = starts.get(before);
      if (adjacent === undefined) starts.set(before, [id]);
      else adjacent.push(id);
    }
  }
  return starts;
}

function laterNeighbours(walk: Walk, id: MemoryId): readonly MemoryId[] {
  const cached = walk.later.get(id);
  if (cached !== undefined) return cached;
  const next = neighbours(walk.db, id, "later");
  walk.later.set(id, next);
  return next;
}

function survivingEnds(
  walk: Walk,
  from: MemoryId,
  starts: readonly MemoryId[],
): ReadonlySet<MemoryId> {
  const home = scopeOf(walk, from);
  const found = new Set<MemoryId>();
  if (home === undefined) return found;
  const seen = new Set(starts);
  const queue = [...starts];
  for (const next of queue) {
    for (const id of laterNeighbours(walk, next)) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (scopeOf(walk, id) !== home) continue;
      if (walk.deleting.has(id)) queue.push(id);
      else found.add(id);
    }
  }
  return found;
}

/** Links surviving predecessors to surviving successors of the records about to be deleted. */
export function bridgeSupersessionAcrossDeletes(
  db: DatabaseSync,
  deleting: ReadonlySet<MemoryId>,
  nowMs: number,
  cipher: MemoryContentCipher,
): number {
  let inserted = 0;
  const walk: Walk = { db, deleting, scopes: new Map(), later: new Map() };
  for (const [fromMemoryId, starts] of survivingStarts(walk)) {
    const existing = new Set(laterNeighbours(walk, fromMemoryId));
    for (const toMemoryId of survivingEnds(walk, fromMemoryId, starts)) {
      if (fromMemoryId === toMemoryId || existing.has(toMemoryId)) continue;
      insertEdgeRow(
        db,
        {
          id: randomUUID() as MemoryEdgeId,
          schemaVersion: "1",
          fromMemoryId,
          toMemoryId,
          kind: "supersedes",
          createdAt: nowMs,
          provenanceSummary: BRIDGE_PROVENANCE,
        },
        cipher,
      );
      inserted += 1;
    }
  }
  return inserted;
}
