// Upgrade lab (#4956), shared session helpers: proof that a run left the person's own Keiko folders
// alone. Before and after a run the bench takes a body-free listing of those folders (relative
// names, kinds, sizes and modification times, never contents) and compares the two digests. Links
// inside a folder are listed without following them and make it incomplete. A guarded folder
// that is itself a link is listed where it points.
import { createHash } from "node:crypto";
import { lstatSync, opendirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

import { BenchError } from "./bench-error.mjs";

const MAX_ENTRIES = 200_000;
// A person may move Keiko's folders with these variables; the bench guards those folders too.
const FOLDER_VARIABLES = Object.freeze([
  "KEIKO_STATE_DIR",
  "KEIKO_UI_DATA_DIR",
  "KEIKO_MEMORY_DIR",
]);

/** Code-unit order: the same listing on every machine. */
function ordinal(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function homeFolders(env, platform) {
  const home = platform === "win32" ? (env.USERPROFILE ?? env.HOME) : env.HOME;
  if (home === undefined || home === "") return [];
  return [
    join(home, ".keiko"),
    join(home, ".keiko-standalone"),
    join(home, "Library", "Application Support", "Keiko"),
    join(home, ".local", "opt", "Keiko"),
    join(home, ".local", "share", "keiko"),
    join(home, ".local", "state", "keiko"),
  ];
}

/** Where a person's own Keiko keeps its data and program files on each platform. */
export function realKeikoFolders(env = process.env, platform = process.platform) {
  const candidates = homeFolders(env, platform);
  if (platform === "darwin") candidates.push("/Applications/Keiko.app");
  if (env.LOCALAPPDATA) {
    candidates.push(join(env.LOCALAPPDATA, "Keiko"), join(env.LOCALAPPDATA, "Programs", "Keiko"));
  }
  if (env.APPDATA) candidates.push(join(env.APPDATA, "Keiko"));
  for (const name of FOLDER_VARIABLES) {
    const value = env[name];
    if (typeof value === "string" && isAbsolute(value)) candidates.push(value);
  }
  return [...new Set(candidates)];
}

const ABSENT = new Set(["ENOENT", "ENOTDIR"]);

/**
 * Where `path` really lies: its nearest existing ancestor with every link resolved, then the rest.
 * Only an absent part is skipped; a link that cannot be resolved throws, so a guard fails closed.
 */
function realLocation(path, real) {
  let existing = resolve(path);
  const rest = [];
  for (;;) {
    try {
      return join(real(existing), ...rest);
    } catch (error) {
      if (!ABSENT.has(error?.code)) throw error;
      if (dirname(existing) === existing) return resolve(path);
      rest.unshift(basename(existing));
      existing = dirname(existing);
    }
  }
}

/** A guarded folder's places; one whose link cannot be resolved is compared as written. */
function folderPlaces(folder, real) {
  try {
    return [resolve(folder), realLocation(folder, real)];
  } catch {
    return [resolve(folder)];
  }
}

function within(target, root) {
  return target === root || target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/**
 * The guarded folder that holds `path` (or is it), or undefined, also through a link on the way.
 * Case is ignored on Windows. A path whose links cannot be resolved throws `output-folder`.
 */
export function realFolderHolding(
  path,
  folders,
  platform = process.platform,
  real = realpathSync.native,
) {
  const fold = (value) => (platform === "win32" ? value.toLowerCase() : value);
  let located;
  try {
    located = realLocation(path, real);
  } catch (error) {
    throw new BenchError(
      "output-folder",
      "a link on the way to the output folder cannot be resolved",
      {
        cause: error,
      },
    );
  }
  const targets = [resolve(path), located].map(fold);
  return folders.find((folder) => {
    const roots = folderPlaces(folder, real).map(fold);
    return targets.some((target) => roots.some((root) => within(target, root)));
  });
}

function kindOf(stats) {
  if (stats.isSymbolicLink()) return "l";
  if (stats.isDirectory()) return "d";
  return stats.isFile() ? "f" : "o";
}

/** The entry's `lstat`, undefined when it is gone, or `"unreadable"` when it cannot be read. */
function entryStats(path, stat) {
  try {
    return stat(path, { throwIfNoEntry: false });
  } catch {
    return "unreadable";
  }
}

function targetKind(target) {
  if (target === undefined) return "gone";
  return typeof target === "string" ? target : kindOf(target);
}

function* directoryEntries(path) {
  const directory = opendirSync(path);
  try {
    for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
      yield entry.name;
    }
  } finally {
    directory.closeSync();
  }
}

function boundedNames(path, listing, readdir) {
  const names = [];
  for (const name of readdir(path)) {
    names.push(name);
    listing.remaining -= 1;
    if (listing.remaining === 0) break;
  }
  return names.sort(ordinal);
}

function unreadableEntry(listing, label, path) {
  listing.unreadable = true;
  listing.lines.push(`${label}\0${path}\0unreadable`);
}

function recordChild(root, child, label, listing, lstat) {
  const stats = entryStats(join(root, child), lstat);
  if (stats === undefined) return undefined;
  if (stats === "unreadable") {
    unreadableEntry(listing, label, child);
    return undefined;
  }
  const kind = kindOf(stats);
  listing.lines.push(
    `${label}\0${child}\0${kind}\0${String(stats.size)}\0${String(stats.mtimeMs)}`,
  );
  if (kind === "l") listing.unreadable = true;
  return kind;
}

function listFolder(root, label, listing, io) {
  const stack = [""];
  while (stack.length > 0 && listing.remaining > 0) {
    const relative = stack.pop();
    let names;
    try {
      names = boundedNames(join(root, relative), listing, io.readdir);
    } catch {
      listing.remaining = Math.max(0, listing.remaining - 1);
      unreadableEntry(listing, label, relative);
      continue;
    }
    for (const name of names) {
      const child = relative === "" ? name : `${relative}/${name}`;
      if (recordChild(root, child, label, listing, io.lstat) === "d") stack.push(child);
    }
  }
}

const LISTING_IO = Object.freeze({ lstat: lstatSync, stat: statSync, readdir: directoryEntries });

/**
 * A digest of the listing of every folder in `folders` that exists, how many there were, and whether
 * something could not be read: two equal digests then prove nothing about that part.
 */
export function listingDigest(folders, overrides = {}) {
  const io = { ...LISTING_IO, ...overrides };
  const listing = { lines: [], remaining: MAX_ENTRIES, unreadable: false };
  let present = 0;
  folders.forEach((folder, index) => {
    const label = String(index);
    const stats = entryStats(folder, io.lstat);
    if (stats === undefined) return;
    present += 1;
    if (listing.remaining === 0) return;
    listing.remaining -= 1;
    if (stats === "unreadable") {
      unreadableEntry(listing, label, ".");
      return;
    }
    // A guarded folder that is a link is listed where it points; the link itself is listed too.
    const target = stats.isSymbolicLink() ? entryStats(folder, io.stat) : stats;
    if (target === "unreadable") listing.unreadable = true;
    listing.lines.push(
      `${label}\0.\0${kindOf(stats)}\0${targetKind(target)}\0${String(stats.mtimeMs)}`,
    );
    if (typeof target === "object" && target.isDirectory()) listFolder(folder, label, listing, io);
  });
  return {
    digest: createHash("sha256").update(listing.lines.join("\n"), "utf8").digest("hex"),
    present,
    truncated: listing.remaining === 0,
    unreadable: listing.unreadable,
  };
}
