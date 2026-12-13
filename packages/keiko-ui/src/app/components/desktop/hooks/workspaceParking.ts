// Parked Chats (#4681, owner decision 2026-12-12): a layout that opens with more Chats than the
// parallel-session limit (restored, synced from another tab, or open when the limit is lowered)
// keeps the excess as parked windows. A parked Chat is not on the canvas and does not count toward
// the limit, but it stays part of the persisted layout with its configuration and its connections,
// so neither the clipboard nor a reload can lose it. Parked Chats reopen on their own, most recent
// first, as soon as the limit leaves room again.
import type { AppWindow, Connection } from "../windows/types";
import type { WindowType } from "../windows/WindowsRegistry";
import { admitWorkspaceWindows, windowsOverParallelLimit } from "./workspaceClipboard";
import { MAX_WORKSPACE_WINDOWS, workspaceWindowIdentity } from "./workspace-persistence";

export interface ParkedWorkspace {
  readonly wins: readonly AppWindow[];
  readonly conns: readonly Connection[];
}

export const NO_PARKED_WORKSPACE: ParkedWorkspace = { wins: [], conns: [] };

/**
 * Windows the canvas may still hold: the persisted layout carries the parked Chats after the open
 * windows, and it holds at most MAX_WORKSPACE_WINDOWS, so every parked Chat takes one place. Every
 * way a window opens (a new window, a paste, a cut restored, a parked Chat reopened) is admitted
 * against this, so a save never cuts a parked Chat off the end of the layout.
 */
export function workspaceWindowCapacity(parked: ParkedWorkspace): number {
  return Math.max(0, MAX_WORKSPACE_WINDOWS - parked.wins.length);
}

interface WorkspaceLayout {
  readonly wins: AppWindow[];
  readonly conns: Connection[];
}

function touches(conn: Connection, ids: ReadonlySet<string>): boolean {
  return ids.has(conn.a) || ids.has(conn.b);
}

function withoutParkedFlag(win: AppWindow): AppWindow {
  const { parked: _parked, ...open } = win;
  return open;
}

/** Splits a persisted layout into what is open on the canvas and what is parked. */
export function splitParkedWorkspace(layout: WorkspaceLayout): {
  readonly open: WorkspaceLayout;
  readonly parked: ParkedWorkspace;
} {
  const parkedIds = new Set(layout.wins.filter((win) => win.parked === true).map((win) => win.id));
  if (parkedIds.size === 0) return { open: layout, parked: NO_PARKED_WORKSPACE };
  return {
    open: {
      wins: layout.wins.filter((win) => !parkedIds.has(win.id)),
      conns: layout.conns.filter((conn) => !touches(conn, parkedIds)),
    },
    parked: {
      wins: layout.wins.filter((win) => parkedIds.has(win.id)).map(withoutParkedFlag),
      conns: layout.conns.filter((conn) => touches(conn, parkedIds)),
    },
  };
}

/** Whether a parked window shows the same Chat as an open window (it then has nothing to add). */
function sameWindow(open: AppWindow, parked: AppWindow): boolean {
  const identity = workspaceWindowIdentity(parked);
  return identity !== undefined && identity === workspaceWindowIdentity(open);
}

function freeWindowId(id: string, taken: Set<string>): string {
  let suffix = 1;
  while (taken.has(`${id}-p${suffix.toString(36)}`)) suffix += 1;
  const next = `${id}-p${suffix.toString(36)}`;
  taken.add(next);
  return next;
}

function renamedConnection(conn: Connection, renamed: ReadonlyMap<string, string>): Connection {
  const a = renamed.get(conn.a) ?? conn.a;
  const b = renamed.get(conn.b) ?? conn.b;
  return a === conn.a && b === conn.b ? conn : { ...conn, id: `${a}~${b}`, a, b };
}

/**
 * The single place where the open windows and the parked Chats meet. Window ids come from the open
 * canvas alone, so a new window can take the id of a parked Chat; both must survive with their own
 * connections. A parked Chat whose id an open window of ANOTHER Chat holds gets a free id (its
 * connections follow); one that shows the same Chat as an open window stays as it is, and the
 * persisted layout's identity rule drops it in favour of the open one.
 */
export function distinctParkedWorkspace(
  openWins: readonly AppWindow[],
  parked: ParkedWorkspace,
): ParkedWorkspace {
  const openById = new Map(openWins.map((win) => [win.id, win]));
  const colliding = parked.wins.filter((win) => {
    const open = openById.get(win.id);
    return open !== undefined && !sameWindow(open, win);
  });
  if (colliding.length === 0) return parked;
  const taken = new Set([...openById.keys(), ...parked.wins.map((win) => win.id)]);
  const renamed = new Map(colliding.map((win) => [win.id, freeWindowId(win.id, taken)]));
  return {
    wins: parked.wins.map((win) => {
      const id = renamed.get(win.id);
      return id === undefined ? win : { ...win, id };
    }),
    conns: parked.conns.map((conn) => renamedConnection(conn, renamed)),
  };
}

/** The layout as it is persisted: the open windows first, then the parked ones, marked. */
export function mergeParkedWorkspace(
  wins: AppWindow[],
  conns: Connection[],
  parked: ParkedWorkspace,
): WorkspaceLayout {
  if (parked.wins.length === 0) return { wins, conns };
  const distinct = distinctParkedWorkspace(wins, parked);
  return {
    wins: [...wins, ...distinct.wins.map((win): AppWindow => ({ ...win, parked: true }))],
    conns: [...conns, ...distinct.conns],
  };
}

export interface ParkingChange {
  /** Windows that leave the canvas for the parked list. */
  readonly parkedIds: ReadonlySet<string>;
  /** Parked windows that come back to the canvas, with the connections they bring back. */
  readonly reopened: ParkedWorkspace;
  readonly parked: ParkedWorkspace;
  readonly typeLimitReached?: WindowType;
}

/** The open Chats over the limit leave the canvas, with every connection that touches them. */
export function parkOverLimit(
  wins: readonly AppWindow[],
  conns: readonly Connection[],
  parked: ParkedWorkspace,
  parallelSessionLimit: number,
): ParkingChange | null {
  const { excess, typeLimitReached } = windowsOverParallelLimit(wins, parallelSessionLimit);
  if (excess.length === 0) return null;
  const parkedIds = new Set(excess.map((win) => win.id));
  const next: ParkedWorkspace = {
    wins: [...parked.wins, ...excess],
    conns: [...parked.conns, ...conns.filter((conn) => touches(conn, parkedIds))],
  };
  return {
    parkedIds,
    reopened: NO_PARKED_WORKSPACE,
    parked: next,
    ...(typeLimitReached === undefined ? {} : { typeLimitReached }),
  };
}

function alreadyOpen(wins: readonly AppWindow[]): (win: AppWindow) => boolean {
  const identities = new Set(wins.map(workspaceWindowIdentity));
  return (win) => {
    const identity = workspaceWindowIdentity(win);
    return identity !== undefined && identities.has(identity);
  };
}

/**
 * Parked Chats that fit under the limit again come back, most recent (highest z) first. A parked
 * window whose id or Chat is open again (the same Chat reopened from its history) has nothing left
 * to bring back and leaves the parked list.
 */
export function reopenParked(
  wins: readonly AppWindow[],
  current: ParkedWorkspace,
  parallelSessionLimit: number,
): ParkingChange | null {
  if (current.wins.length === 0) return null;
  // A parked Chat whose id a different open window took comes back under a free id.
  const parked = distinctParkedWorkspace(wins, current);
  const isOpen = alreadyOpen(wins);
  const candidates = parked.wins.filter((win) => !isOpen(win)).sort((a, b) => b.z - a.z);
  // A reopened Chat only moves from the parked list to the canvas, so the layout does not grow:
  // the canvas is bounded by the whole cap here, never by the parked places it is giving back.
  const admitted = admitWorkspaceWindows(
    wins,
    candidates,
    parallelSessionLimit,
    MAX_WORKSPACE_WINDOWS,
  ).admitted;
  const stale = parked.wins.length - candidates.length;
  if (admitted.length === 0 && stale === 0) {
    return parked === current
      ? null
      : { parkedIds: new Set(), reopened: NO_PARKED_WORKSPACE, parked };
  }
  const back = new Set(admitted.map((win) => win.id));
  const remaining = candidates.filter((win) => !back.has(win.id));
  const remainingIds = new Set(remaining.map((win) => win.id));
  const openIds = new Set([...wins.map((win) => win.id), ...back]);
  return {
    parkedIds: new Set(),
    reopened: {
      wins: admitted,
      conns: parked.conns.filter(
        (conn) => !touches(conn, remainingIds) && openIds.has(conn.a) && openIds.has(conn.b),
      ),
    },
    parked: {
      wins: remaining,
      conns: parked.conns.filter((conn) => touches(conn, remainingIds)),
    },
  };
}

export interface WorkspaceTeardownIndex {
  readonly winsById: ReadonlyMap<string, AppWindow>;
  readonly connsByEndpoint: ReadonlyMap<string, readonly Connection[]>;
}

/**
 * What closing or cutting a window tears down: its connections to open windows and to parked
 * Chats alike. A parked Chat keeps its relationships (it is only off the canvas), so a Files
 * window closed while its Chat is parked still unbinds that Chat's scope exactly once, and the
 * edge leaves the parked list only after the unbind succeeded.
 */
export function workspaceTeardownIndex(
  winsById: ReadonlyMap<string, AppWindow>,
  connsByEndpoint: ReadonlyMap<string, readonly Connection[]>,
  current: ParkedWorkspace,
): WorkspaceTeardownIndex {
  if (current.wins.length === 0) return { winsById, connsByEndpoint };
  const parked = distinctParkedWorkspace([...winsById.values()], current);
  const allWins = new Map(winsById);
  for (const win of parked.wins) if (!allWins.has(win.id)) allWins.set(win.id, win);
  const allConns = new Map<string, Connection[]>();
  for (const [endpoint, conns] of connsByEndpoint) allConns.set(endpoint, [...conns]);
  for (const conn of parked.conns) {
    for (const endpoint of [conn.a, conn.b]) {
      const list = allConns.get(endpoint);
      if (list === undefined) allConns.set(endpoint, [conn]);
      else if (!list.some((known) => known.id === conn.id)) list.push(conn);
    }
  }
  return { winsById: allWins, connsByEndpoint: allConns };
}

/** The parked list without the connections whose teardown has been acknowledged. */
export function withoutParkedConnections(
  parked: ParkedWorkspace,
  removed: ReadonlySet<string>,
): ParkedWorkspace {
  if (!parked.conns.some((conn) => removed.has(conn.id))) return parked;
  return { wins: parked.wins, conns: parked.conns.filter((conn) => !removed.has(conn.id)) };
}

/**
 * The parked list without the connections whose open peer is gone. A window can leave the canvas
 * without a teardown (an undone tool toggle); its edge to a parked Chat then names a window id that
 * a later window of the same type may take again, and reopening the Chat would attach it to a
 * window it was never bound to. Each edge keeps only endpoints that are parked or open right now.
 */
export function pruneParkedConnections(
  current: ParkedWorkspace,
  openWins: readonly AppWindow[],
): ParkedWorkspace {
  const parked = distinctParkedWorkspace(openWins, current);
  if (parked.conns.length === 0) return parked;
  const live = new Set([...openWins.map((win) => win.id), ...parked.wins.map((win) => win.id)]);
  const conns = parked.conns.filter((conn) => live.has(conn.a) && live.has(conn.b));
  return conns.length === parked.conns.length ? parked : { wins: parked.wins, conns };
}
