// Parked Chats (#4681, owner decision 2026-12-12): a layout that opens with more Chats than the
// parallel-session limit (restored, synced from another tab, or open when the limit is lowered)
// keeps the excess as parked windows. A parked Chat is not on the canvas and does not count toward
// the limit, but it stays part of the persisted layout with its configuration and its connections,
// so neither the clipboard nor a reload can lose it. Parked Chats reopen on their own, most recent
// first, as soon as the limit leaves room again.
import type { AppWindow, Connection } from "../windows/types";
import type { WindowType } from "../windows/WindowsRegistry";
import { admitWorkspaceWindows, windowsOverParallelLimit } from "./workspaceClipboard";
import { workspaceWindowIdentity } from "./workspace-persistence";

export interface ParkedWorkspace {
  readonly wins: readonly AppWindow[];
  readonly conns: readonly Connection[];
}

export const NO_PARKED_WORKSPACE: ParkedWorkspace = { wins: [], conns: [] };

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

/** The layout as it is persisted: the open windows first, then the parked ones, marked. */
export function mergeParkedWorkspace(
  wins: AppWindow[],
  conns: Connection[],
  parked: ParkedWorkspace,
): WorkspaceLayout {
  if (parked.wins.length === 0) return { wins, conns };
  return {
    wins: [...wins, ...parked.wins.map((win): AppWindow => ({ ...win, parked: true }))],
    conns: [...conns, ...parked.conns],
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
  const ids = new Set(wins.map((win) => win.id));
  const identities = new Set(wins.map(workspaceWindowIdentity));
  return (win) => {
    const identity = workspaceWindowIdentity(win);
    return ids.has(win.id) || (identity !== undefined && identities.has(identity));
  };
}

/**
 * Parked Chats that fit under the limit again come back, most recent (highest z) first. A parked
 * window whose id or Chat is open again (the same Chat reopened from its history) has nothing left
 * to bring back and leaves the parked list.
 */
export function reopenParked(
  wins: readonly AppWindow[],
  parked: ParkedWorkspace,
  parallelSessionLimit: number,
): ParkingChange | null {
  if (parked.wins.length === 0) return null;
  const isOpen = alreadyOpen(wins);
  const candidates = parked.wins.filter((win) => !isOpen(win)).sort((a, b) => b.z - a.z);
  const admitted = admitWorkspaceWindows(wins, candidates, parallelSessionLimit).admitted;
  const stale = parked.wins.length - candidates.length;
  if (admitted.length === 0 && stale === 0) return null;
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
