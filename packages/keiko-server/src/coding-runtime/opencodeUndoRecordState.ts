import { glob } from "node:fs/promises";
import { join } from "node:path";

/**
 * Body-free facts about the runtime's own record of a turn, for the line that says an Undo cannot
 * reach the turn's edits (#3897): counts and closed words, never a path.
 */
export const UNDO_RECORD_STATES = ["absent", "initialising", "ready", "unreadable"] as const;

export type UndoRecordState = (typeof UNDO_RECORD_STATES)[number];

export interface TurnNotRecordedFacts {
  readonly missingFileCount: number;
  readonly diffFileCount: number;
  readonly snapshotStepCount: number;
  readonly undoRecord?: UndoRecordState;
  readonly dataPathLength?: number;
}

// The pinned runtime makes the record as `<worktree>.init-<process id>-<suffix>`, then renames it.
const INITIALISING = ".init-";

/** The turn's assistant steps that carry a snapshot id (`snapshot.start` or `snapshot.end`). */
export function snapshotStepCount(
  messages: readonly Readonly<Record<string, unknown>>[],
  from: string | undefined,
): number {
  const start = messages.findIndex((message) => message.id === from);
  if (start < 0) return 0;
  return messages.slice(start).filter(carriesSnapshot).length;
}

function carriesSnapshot(message: Readonly<Record<string, unknown>>): boolean {
  if (message.type !== "assistant") return false;
  const { snapshot } = message;
  if (typeof snapshot !== "object" || snapshot === null) return false;
  const ids = snapshot as Readonly<Record<string, unknown>>;
  return typeof ids.start === "string" || typeof ids.end === "string";
}

export async function undoRecordFacts(
  dataDirectory: string | undefined,
): Promise<Pick<TurnNotRecordedFacts, "undoRecord" | "dataPathLength">> {
  if (dataDirectory === undefined) return {};
  return {
    // A scan that fails is named on the line; it never costs the turn its image.
    undoRecord: await undoRecordState(join(dataDirectory, "snapshot")).catch(
      () => "unreadable" as const,
    ),
    dataPathLength: dataDirectory.length,
  };
}

/** The records are `snapshot/<project>/<worktree>`; a missing folder holds none. */
async function undoRecordState(root: string): Promise<UndoRecordState> {
  let state: UndoRecordState = "absent";
  for await (const entry of glob("*/*", { cwd: root, withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.includes(INITIALISING)) return "ready";
    state = "initialising";
  }
  return state;
}
