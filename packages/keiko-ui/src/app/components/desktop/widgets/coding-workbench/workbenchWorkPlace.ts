import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";

import { WORK_PLACES_RECORDED_CFG_KEY } from "../../hooks/codingWorkbenchSlots";
import type { WindowCfgRecord } from "../../windows/WindowsRegistry";
import type { WorkbenchExecutionLocation } from "./CodingWorkbenchRepositorySelector";

/**
 * Where this window worked, by repository. It is written, never inferred: a window from a version
 * that kept no record has an empty and incomplete one, and that is no statement about any place.
 */
export interface WorkPlaceRecord {
  /** Written when the window was created: whatever the record does not name never happened. */
  readonly complete: boolean;
  readonly worktreeRoots: readonly string[];
  /** The person's choice, or a workspace seen in a window whose record is complete. */
  readonly localRoots: readonly string[];
  /** The server knows of a worktree here that this window does not: only the person's answer counts. */
  readonly openRoots: readonly string[];
}

export const UNKNOWN_WORK_PLACES: WorkPlaceRecord = {
  complete: false,
  worktreeRoots: [],
  localRoots: [],
  openRoots: [],
};

/** What the window's configuration says about where it worked; no entry is no statement (#4931). */
export function workPlacesOf(cfg: WindowCfgRecord): WorkPlaceRecord {
  const { followedWorktreeRoots, localWorkRoots, openWorkRoots } = cfg;
  return {
    // A new window writes both lists: without one of them the record has a gap, whatever its mark says.
    complete:
      cfg[WORK_PLACES_RECORDED_CFG_KEY] === true &&
      Array.isArray(followedWorktreeRoots) &&
      Array.isArray(openWorkRoots),
    worktreeRoots: Array.isArray(followedWorktreeRoots) ? followedWorktreeRoots : [],
    localRoots: Array.isArray(localWorkRoots) ? localWorkRoots : [],
    openRoots: Array.isArray(openWorkRoots) ? openWorkRoots : [],
  };
}

export function workPlacesPatch(record: WorkPlaceRecord): WindowCfgRecord {
  return {
    [WORK_PLACES_RECORDED_CFG_KEY]: record.complete ? true : undefined,
    followedWorktreeRoots: record.worktreeRoots,
    localWorkRoots: record.localRoots,
    openWorkRoots: record.openRoots,
  };
}

/**
 * "lost": the worktree is gone. "lost-worktree-only": the same, and the runtime does not work in the
 * person's own folder. "unknown": nothing says where this window works. "folder": this is no
 * repository, so there is no worktree to offer, and nothing says the window works here.
 * "unsupported": the same, but the runtime does not work in place either, so there is no answer
 * except another repository.
 */
export type StartPlaceQuestion =
  "lost" | "lost-worktree-only" | "unknown" | "folder" | "unsupported";

/** The question has an answer for the person to give, and its own notice. */
export function asksForPlace(
  question: StartPlaceQuestion | undefined,
): question is Exclude<StartPlaceQuestion, "unsupported"> {
  return question !== undefined && question !== "unsupported";
}

export interface StartPlace {
  readonly location: WorkbenchExecutionLocation;
  /** The person answers this before anything is bound. Until then `location` is never Local. */
  readonly question?: StartPlaceQuestion;
}

export interface StartPlaceInput {
  readonly root: string | null;
  /** The root is an ordinary folder, not a Git repository. A run there works in place or not at all. */
  readonly folder?: boolean;
  /** The person's own choice for this window and this repository. */
  readonly selected: WorkbenchExecutionLocation | undefined;
  /** The active workspace of this window's slot. */
  readonly instance: WorkspaceInstance | null;
  readonly offered: readonly WorkbenchExecutionLocation[] | undefined;
  /** Absent, nothing is known. */
  readonly record: WorkPlaceRecord | undefined;
}

function recordedPlace(
  root: string,
  record: WorkPlaceRecord,
): WorkbenchExecutionLocation | undefined {
  if (record.openRoots.includes(root)) return undefined;
  if (record.worktreeRoots.includes(root)) return "worktree";
  return record.localRoots.includes(root) || record.complete ? "local" : undefined;
}

function knownPlace(
  input: StartPlaceInput,
  record: WorkPlaceRecord,
): WorkbenchExecutionLocation | undefined {
  const { root, selected, instance } = input;
  if (selected !== undefined) return selected;
  if (root === null) return "local";
  if (instance?.repositoryRoot === root)
    return instance.executionLocation === "local" ? "local" : "worktree";
  return recordedPlace(root, record);
}

/**
 * #4068: the location a runtime can confine wins over any preference. Behind the Windows broker the
 * runtime confines only a Keiko-managed worktree, so a saved or default `local` becomes `worktree`
 * rather than binding a checkout the server would refuse. Absent, every location is offered.
 */
function offeredPlace(
  location: WorkbenchExecutionLocation,
  offered: readonly WorkbenchExecutionLocation[] | undefined,
): WorkbenchExecutionLocation {
  if (offered === undefined || offered.includes(location)) return location;
  return offered[0] ?? location;
}

function offersLocal(offered: readonly WorkbenchExecutionLocation[] | undefined): boolean {
  return offered === undefined || offered.includes("local");
}

// No worktree can be made here. The window works in the folder already, or what is known says Local
// and the runtime works in place; a worktree the person chose or lost does not turn into the folder.
function folderPlace(input: StartPlaceInput, record: WorkPlaceRecord): StartPlace {
  const { root, instance, offered } = input;
  const inPlace = offersLocal(offered);
  const worksHere = instance?.workspaceKind === "folder" && instance.repositoryRoot === root;
  if (worksHere) return { location: "local" };
  if (!inPlace) return { location: "worktree", question: "unsupported" };
  return knownPlace(input, record) === "local"
    ? { location: "local" }
    : { location: "worktree", question: "folder" };
}

/**
 * The one rule for where a window's next run works (#4931). Local is the person's own folder: it is
 * used only when the person chose it for this window and repository, when the window works there
 * already, or when the window was created new and never worked in this repository. In every other
 * case the window asks.
 */
export function startPlaceOf(input: StartPlaceInput): StartPlace {
  const { root, instance, offered, record = UNKNOWN_WORK_PLACES } = input;
  if (input.folder === true) return folderPlace(input, record);
  const known = knownPlace(input, record);
  if (known === undefined) {
    return offersLocal(offered)
      ? { location: "worktree", question: "unknown" }
      : { location: offeredPlace("worktree", offered) };
  }
  const location = offeredPlace(known, offered);
  const lost =
    location === "worktree" &&
    root !== null &&
    instance === null &&
    record.worktreeRoots.includes(root);
  return lost
    ? { location, question: offersLocal(offered) ? "lost" : "lost-worktree-only" }
    : { location };
}

// One entry per repository and place; the oldest leaves first.
const MAX_RECORDED_ROOTS = 16;

function movedTo(
  roots: readonly string[],
  root: string,
  holds: boolean,
): { readonly roots: readonly string[]; readonly dropped: boolean } {
  const others = roots.filter((entry) => entry !== root);
  const next = holds ? [root, ...others] : others;
  return { roots: next.slice(0, MAX_RECORDED_ROOTS), dropped: next.length > MAX_RECORDED_ROOTS };
}

/** The record with `place` for this repository; the same object when it says so already. */
export function workPlacesAfter(
  record: WorkPlaceRecord,
  root: string,
  place: WorkbenchExecutionLocation,
): WorkPlaceRecord {
  const inWorktree = place === "worktree";
  const current = inWorktree ? record.worktreeRoots : record.localRoots;
  const other = inWorktree ? record.localRoots : record.worktreeRoots;
  const settled = !other.includes(root) && !record.openRoots.includes(root);
  if (current[0] === root && settled) return record;
  const worktrees = movedTo(record.worktreeRoots, root, inWorktree);
  const locals = movedTo(record.localRoots, root, !inWorktree);
  return {
    // A forgotten worktree must not read as "never worked there".
    complete: record.complete && !worktrees.dropped,
    worktreeRoots: worktrees.roots,
    localRoots: locals.roots,
    openRoots: record.openRoots.filter((entry) => entry !== root),
  };
}

/** The record once the server refused the person's own folder here: the window asks. */
export function workPlacesRefused(record: WorkPlaceRecord, root: string): WorkPlaceRecord {
  const open = movedTo(record.openRoots, root, true);
  return {
    complete: record.complete && !open.dropped,
    worktreeRoots: record.worktreeRoots.filter((entry) => entry !== root),
    localRoots: record.localRoots.filter((entry) => entry !== root),
    openRoots: open.roots,
  };
}

/**
 * The record once the person opens a task of this repository from History: the task has its own
 * place, so what the window did before says nothing about it. Unless its workspace opens with it and
 * says where, the window asks.
 */
export function workPlacesWithTask(record: WorkPlaceRecord, root: string): WorkPlaceRecord {
  if (record.complete) return workPlacesAfter(record, root, "worktree");
  return {
    ...record,
    complete: false,
    worktreeRoots: record.worktreeRoots.filter((entry) => entry !== root),
    localRoots: record.localRoots.filter((entry) => entry !== root),
  };
}
