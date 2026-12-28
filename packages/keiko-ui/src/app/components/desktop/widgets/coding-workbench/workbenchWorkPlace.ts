import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";

import {
  WORK_PLACES_RECORDED_CFG_KEY,
  followedWorktreeOf,
  followedWorktreeText,
  type FollowedWorktree,
} from "../../hooks/codingWorkbenchSlots";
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
  /**
   * The server refused to go on here unasked: only the person's answer counts. With an entry in
   * `worktreeRoots` the window's worktree is gone; without one the server knows of a worktree that
   * this window does not.
   */
  readonly openRoots: readonly string[];
  /**
   * Which worktree the window worked in last, one per repository. A repository names several: the
   * branch's own, a new one beside it, one of a task from Coding History. It stays while the window
   * works in Local, so "Worktree" leads back to it. A root in `worktreeRoots` can be without one:
   * an earlier version wrote only the repository, and a worktree that is gone is forgotten.
   */
  readonly worktreeTasks?: readonly FollowedWorktree[] | undefined;
}

export const UNKNOWN_WORK_PLACES: WorkPlaceRecord = {
  complete: false,
  worktreeRoots: [],
  localRoots: [],
  openRoots: [],
};

/** What the window's configuration says about where it worked; no entry is no statement (#4931). */
export function workPlacesOf(cfg: WindowCfgRecord): WorkPlaceRecord {
  const { followedWorktreeRoots, followedWorktreeTasks, localWorkRoots, openWorkRoots } = cfg;
  return {
    // A new window writes both lists: without one of them the record has a gap, whatever its mark says.
    complete:
      cfg[WORK_PLACES_RECORDED_CFG_KEY] === true &&
      Array.isArray(followedWorktreeRoots) &&
      Array.isArray(openWorkRoots),
    worktreeRoots: Array.isArray(followedWorktreeRoots) ? followedWorktreeRoots : [],
    localRoots: Array.isArray(localWorkRoots) ? localWorkRoots : [],
    openRoots: Array.isArray(openWorkRoots) ? openWorkRoots : [],
    ...(followedWorktreeTasks !== undefined
      ? {
          worktreeTasks: (Array.isArray(followedWorktreeTasks) ? followedWorktreeTasks : [])
            .map(followedWorktreeOf)
            .filter((entry) => entry !== undefined),
        }
      : {}),
  };
}

/** The worktree this window worked in last in the repository, as far as the record names one. */
export function lastWorktreeOf(
  record: WorkPlaceRecord | undefined,
  root: string | null,
): FollowedWorktree | undefined {
  return record?.worktreeTasks?.find((entry) => entry.root === root);
}

/** What the record keeps of the active workspace: its worktree, if it is one and could be read back. */
export function followedWorktree(instance: WorkspaceInstance | null): FollowedWorktree | undefined {
  if (instance === null || instance.executionLocation === "local") return undefined;
  const { repositoryRoot: root, taskId, baseBranch } = instance;
  return followedWorktreeOf(followedWorktreeText({ root, taskId, baseBranch }));
}

export function workPlacesPatch(record: WorkPlaceRecord): WindowCfgRecord {
  return {
    [WORK_PLACES_RECORDED_CFG_KEY]: record.complete ? true : undefined,
    followedWorktreeRoots: record.worktreeRoots,
    localWorkRoots: record.localRoots,
    openWorkRoots: record.openRoots,
    ...(record.worktreeTasks === undefined
      ? {}
      : { followedWorktreeTasks: record.worktreeTasks.map(followedWorktreeText) }),
  };
}

/**
 * "lost": the worktree is gone. "lost-worktree-only": the same, and the runtime does not work in the
 * person's own folder. "unknown": nothing says where this window works. "unknown-worktree-only":
 * the prior worktree is unidentified and the runtime requires one. "folder": this is no
 * repository, so there is no worktree to offer, and nothing says the window works here.
 * "unsupported": the same, but the runtime does not work in place either, so there is no answer
 * except another repository.
 */
export type StartPlaceQuestion =
  "lost" | "lost-worktree-only" | "unknown" | "unknown-worktree-only" | "folder" | "unsupported";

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
  /**
   * The window comes back to the worktree it worked in here. Whether that is still there only the
   * server can say, so what is bound without the person may go on in it but never make it again.
   */
  readonly resumes?: true;
}

export interface StartPlaceInput {
  readonly root: string | null;
  /** The root is an ordinary folder, not a Git repository. A run there works in place or not at all. */
  readonly folder?: boolean;
  /** The branch the person picked for this repository; without one the window takes what is there. */
  readonly branch?: string | undefined;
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
  if (record.worktreeRoots.includes(root)) return "worktree";
  if (record.openRoots.includes(root)) return undefined;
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

/** The window worked in a worktree of this repository, and that one is not the active workspace. */
function worktreeLeft({ root, instance }: StartPlaceInput, record: WorkPlaceRecord): boolean {
  return root !== null && instance?.repositoryRoot !== root && record.worktreeRoots.includes(root);
}

/**
 * The server said that this worktree is gone, or no workspace is active and this was the last worktree
 * the window worked in. After one of another repository that says nothing about this one.
 */
function isGone({ root, instance }: StartPlaceInput, record: WorkPlaceRecord): boolean {
  if (root === null) return false;
  return record.openRoots.includes(root) || (instance === null && record.worktreeRoots[0] === root);
}

/** The person picked a branch that is not the one of the worktree the window left here. */
function leftOnOtherBranch({ root, branch }: StartPlaceInput, record: WorkPlaceRecord): boolean {
  const last = lastWorktreeOf(record, root);
  return last !== undefined && branch !== undefined && branch !== last.baseBranch;
}

function unknownPlace(offered: StartPlaceInput["offered"]): StartPlace {
  return offersLocal(offered)
    ? { location: "worktree", question: "unknown" }
    : { location: offeredPlace("worktree", offered) };
}

/**
 * The one rule for where a window's next run works (#4931). Local is the person's own folder: it is
 * used only when the person chose it for this window and repository, when the window works there
 * already, or when the window was created new and never worked in this repository. In every other
 * case the window asks.
 */
export function startPlaceOf(input: StartPlaceInput): StartPlace {
  const { offered, record = UNKNOWN_WORK_PLACES } = input;
  if (input.folder === true) return folderPlace(input, record);
  const known = knownPlace(input, record);
  if (known === undefined) return unknownPlace(offered);
  const location = offeredPlace(known, offered);
  if (location === "local" || !worktreeLeft(input, record)) return { location };
  return placeInLeftWorktree(input, record);
}

function placeInLeftWorktree(input: StartPlaceInput, record: WorkPlaceRecord): StartPlace {
  const { offered } = input;
  if (isGone(input, record))
    return { location: "worktree", question: offersLocal(offered) ? "lost" : "lost-worktree-only" };
  if (record.worktreeTasks !== undefined && lastWorktreeOf(record, input.root) === undefined) {
    return {
      location: "worktree",
      question: offersLocal(offered) ? "unknown" : "unknown-worktree-only",
    };
  }
  // The window's worktree is not in doubt, and nothing says where it works on the picked branch.
  return leftOnOtherBranch(input, record)
    ? unknownPlace(offered)
    : { location: "worktree", resumes: true };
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

function sameWorktree(
  left: FollowedWorktree | undefined,
  right: FollowedWorktree | undefined,
): boolean {
  return left?.taskId === right?.taskId && left?.baseBranch === right?.baseBranch;
}

/** One worktree per repository the record still names, so the lists of roots bound this one too. */
function worktreeTasksAfter(
  record: WorkPlaceRecord,
  worktree: FollowedWorktree | undefined,
  roots: readonly string[],
): WorkPlaceRecord["worktreeTasks"] {
  if (worktree === undefined) return record.worktreeTasks;
  const others = (record.worktreeTasks ?? []).filter((entry) => entry.root !== worktree.root);
  return [worktree, ...others].filter((entry) => roots.includes(entry.root));
}

/**
 * The record with `place` for this repository; the same object when it says so already. `worktree`
 * names the managed worktree the window works in now.
 */
export function workPlacesAfter(
  record: WorkPlaceRecord,
  root: string,
  place: WorkbenchExecutionLocation,
  worktree: FollowedWorktree | undefined = lastWorktreeOf(record, root),
): WorkPlaceRecord {
  const inWorktree = place === "worktree";
  const current = inWorktree ? record.worktreeRoots : record.localRoots;
  const other = inWorktree ? record.localRoots : record.worktreeRoots;
  const settled = !other.includes(root) && !record.openRoots.includes(root);
  const named = sameWorktree(lastWorktreeOf(record, root), worktree);
  if (current[0] === root && settled && named) return record;
  const worktrees = movedTo(record.worktreeRoots, root, inWorktree);
  const locals = movedTo(record.localRoots, root, !inWorktree);
  return {
    // A forgotten worktree must not read as "never worked there".
    complete: record.complete && !worktrees.dropped,
    worktreeRoots: worktrees.roots,
    localRoots: locals.roots,
    openRoots: record.openRoots.filter((entry) => entry !== root),
    worktreeTasks: worktreeTasksAfter(record, worktree, [...worktrees.roots, ...locals.roots]),
  };
}

/**
 * The record once the server refused to go on here: the window asks. `refused` is the place it would
 * not open: the person's own folder, or the window's worktree because that is gone. Which worktree it
 * was is forgotten either way: the window does not go back to it by itself.
 */
export function workPlacesRefused(
  record: WorkPlaceRecord,
  root: string,
  refused: WorkbenchExecutionLocation,
): WorkPlaceRecord {
  const open = movedTo(record.openRoots, root, true);
  return {
    complete: record.complete && !open.dropped,
    worktreeRoots:
      refused === "worktree"
        ? record.worktreeRoots
        : record.worktreeRoots.filter((entry) => entry !== root),
    localRoots: record.localRoots.filter((entry) => entry !== root),
    openRoots: open.roots,
    worktreeTasks: record.worktreeTasks?.filter((entry) => entry.root !== root),
  };
}

/**
 * The record once the person opens a task of this repository from History: the task has its own
 * place, so what the window did before says nothing about it. Unless its workspace opens with it and
 * says where, the window asks. An answer the person gave for Local waits until a Local workspace
 * opens again (`useRecordedWorkPlace`).
 */
export function workPlacesWithTask(record: WorkPlaceRecord, root: string): WorkPlaceRecord {
  return { ...workPlacesRefused(record, root, "local"), localRoots: record.localRoots };
}
