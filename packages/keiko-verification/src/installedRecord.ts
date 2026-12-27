// npm's record of an installed tree (`node_modules/.package-lock.json`) holds where each package
// came from, which the source check after an install reads. npm trusts it only while no
// `node_modules` or package folder is newer. A check that writes a tool cache there (Vitest, Vite)
// therefore makes the next install read the tree from disk, where an unchanged package has neither
// source nor integrity, and the source check then refuses the whole tree. Where every recorded
// package is provably as npm left it, the record still holds, and its time is renewed, so that it is
// newer than every folder npm compares it with. Anything else stays as it is.

import {
  closeSync,
  constants,
  fstatSync,
  futimesSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  type BigIntStats,
} from "node:fs";
import { join } from "node:path";

const RECORD = "node_modules/.package-lock.json";
const MAX_RECORD_BYTES = 64n * 1_048_576n;
const MAX_ENTRIES = 200_000;

interface Walk {
  readonly root: string;
  /** When npm wrote its record; a later change time means the entry is not as npm left it. */
  readonly writtenAt: bigint;
  readonly found: Set<string>;
  entries: number;
}

function unchanged(walk: Walk, location: string): BigIntStats | undefined {
  walk.entries += 1;
  if (walk.entries > MAX_ENTRIES) return undefined;
  const stat = lstatSync(join(walk.root, location), { bigint: true });
  return stat.ctimeNs > walk.writtenAt ? undefined : stat;
}

// Everything inside a package: nothing may be newer than the record. A link is judged as itself and
// never followed. Only a package's own `node_modules` holds packages: a folder of that name deeper
// inside (a test fixture that a package ships) is content like any other.
function contentsUnchanged(walk: Walk, location: string, ofPackage: boolean): boolean {
  return readdirSync(join(walk.root, location)).every((name) => {
    const child = `${location}/${name}`;
    if (ofPackage && name === "node_modules" && isFolder(walk, child)) {
      return packagesUnchanged(walk, child);
    }
    const stat = unchanged(walk, child);
    if (stat === undefined) return false;
    return !stat.isDirectory() || contentsUnchanged(walk, child, false);
  });
}

// A folder of packages may itself be newer: a cache written beside the packages changes it, and what
// it holds is compared with the record anyway. A link in its place is judged as an entry.
function isFolder(walk: Walk, location: string): boolean {
  return lstatSync(join(walk.root, location)).isDirectory();
}

function packageUnchanged(walk: Walk, location: string): boolean {
  walk.found.add(location);
  const stat = unchanged(walk, location);
  if (stat === undefined) return false;
  return !stat.isDirectory() || contentsUnchanged(walk, location, true);
}

function scopeUnchanged(walk: Walk, location: string): boolean {
  if (unchanged(walk, location) === undefined) return false;
  return readdirSync(join(walk.root, location)).every((name) =>
    packageUnchanged(walk, `${location}/${name}`),
  );
}

// A package's name cannot begin with a dot: what a dot names beside the packages is npm's own
// record and launchers or a tool's cache (`.vite`, `.vitest-cache`, `.cache`), none of which the
// record says anything about.
function entryUnchanged(walk: Walk, folder: string, name: string): boolean {
  if (name.startsWith(".")) return true;
  const location = `${folder}/${name}`;
  return name.startsWith("@") ? scopeUnchanged(walk, location) : packageUnchanged(walk, location);
}

function packagesUnchanged(walk: Walk, folder: string): boolean {
  return readdirSync(join(walk.root, folder)).every((name) => entryUnchanged(walk, folder, name));
}

function recordedLocations(path: string): readonly string[] | undefined {
  const record: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof record !== "object" || record === null || !("packages" in record)) return undefined;
  const { packages } = record;
  if (typeof packages !== "object" || packages === null) return undefined;
  return Object.keys(packages).filter((location) => location !== "");
}

/**
 * The top `node_modules` and each workspace member's own, whether or not the record names a package
 * in it; undefined when the record leaves the root.
 */
function packageFolders(locations: readonly string[]): ReadonlySet<string> | undefined {
  const folders = new Set(["node_modules"]);
  for (const location of locations) {
    const segments = location.split("/");
    if (segments.includes("..") || segments[0] === "") return undefined;
    const first = segments.indexOf("node_modules");
    const own = first === -1 ? [...segments, "node_modules"] : segments.slice(0, first + 1);
    folders.add(own.join("/"));
  }
  return folders;
}

// A member that was removed, or one with no packages of its own, has no folder to judge. A folder
// reached through a link may lie outside the workspace, where nothing is judged.
function folderAsRecorded(walk: Walk, folder: string): boolean {
  const path = join(walk.root, folder);
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return true;
  if (realpathSync(path) !== join(realpathSync(walk.root), folder)) return false;
  return packagesUnchanged(walk, folder);
}

/** True when every package is the one npm recorded, neither added, removed nor written since. */
function treeAsRecorded(root: string, writtenAt: bigint): boolean {
  const locations = recordedLocations(join(root, RECORD));
  const folders = locations === undefined ? undefined : packageFolders(locations);
  if (locations === undefined || folders === undefined) return false;
  const walk: Walk = { root, writtenAt, found: new Set(), entries: 0 };
  if (![...folders].every((folder) => folderAsRecorded(walk, folder))) return false;
  // The other locations are the members themselves.
  const recorded = locations.filter((location) => location.includes("node_modules/"));
  return recorded.length === walk.found.size && recorded.every((entry) => walk.found.has(entry));
}

/** npm's record, renewed because the tree is still the recorded one, or left as it was. */
export interface InstalledRecord {
  readonly kept: boolean;
  /** Gives a renewed record its own time back when the install did not complete and replace it. */
  readonly settle: (completed: boolean) => void;
}

type Report = (error: unknown) => void;

const LEFT_AS_IT_WAS: InstalledRecord = { kept: false, settle: () => undefined };

// Seconds, rounded up by some microseconds: a double holds today's time to a quarter of one, and the
// time is cut to whole ones when written. It must never come out earlier than the nanoseconds given.
const seconds = (nanoseconds: bigint): number => Number(nanoseconds / 1_000n + 3n) / 1_000_000;

// Through a descriptor that follows no link: the file whose time changes is the record itself.
function setTimes(path: string, atimeNs: bigint, mtimeNs: bigint): void {
  // Windows has no O_NOFOLLOW; there the record was seen to be a plain file just before.
  const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
  const file = openSync(path, constants.O_RDWR | noFollow);
  try {
    if (fstatSync(file).isFile()) futimesSync(file, seconds(atimeNs), seconds(mtimeNs));
  } finally {
    closeSync(file);
  }
}

// One millisecond ahead: the clock is read in whole ones, and a folder written just now can carry a
// fraction of the current one.
function renew(path: string, record: BigIntStats, reportUnreadable: Report): InstalledRecord {
  setTimes(path, record.atimeNs, BigInt(Date.now() + 1) * 1_000_000n);
  const renewed = lstatSync(path, { bigint: true }).mtimeNs;
  return {
    kept: true,
    settle: (completed): void => {
      if (completed) return;
      try {
        // Only the record renewed here: one that npm wrote since keeps its own time. A time that
        // stayed renewed could let an install that never finished pass for a finished one.
        if (lstatSync(path, { bigint: true }).mtimeNs !== renewed) return;
        setTimes(path, record.atimeNs, record.mtimeNs);
      } catch (error) {
        reportUnreadable(error);
      }
    },
  };
}

/**
 * Renews the time of npm's record when the tree is still the recorded one, so that the next install
 * keeps the recorded sources. Undefined without a record; what cannot be read is reported.
 */
export function keepInstalledRecord(
  root: string,
  reportUnreadable: Report,
): InstalledRecord | undefined {
  const path = join(root, RECORD);
  try {
    const record = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (record === undefined) return undefined;
    if (!record.isFile() || record.size > MAX_RECORD_BYTES) return LEFT_AS_IT_WAS;
    return treeAsRecorded(root, record.mtimeNs)
      ? renew(path, record, reportUnreadable)
      : LEFT_AS_IT_WAS;
  } catch (error) {
    // Unreadable is not proven unchanged: npm judges the tree as before, and so does the check.
    reportUnreadable(error);
    return LEFT_AS_IT_WAS;
  }
}
