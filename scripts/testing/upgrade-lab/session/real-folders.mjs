// Upgrade lab (#4956), shared session helpers: proof that a run left the person's own Keiko folders
// alone. Before and after a run the bench takes a body-free listing of those folders (relative
// names, kinds, sizes and modification times, never contents) and compares the two digests. Links
// are listed, never followed.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

const MAX_ENTRIES = 200_000;

/** Where a person's own Keiko keeps its data and program files on each platform. */
export function realKeikoFolders(env = process.env) {
  const home = env.USERPROFILE ?? env.HOME;
  const candidates = [];
  if (home !== undefined && home !== "") {
    candidates.push(
      join(home, ".keiko"),
      join(home, ".keiko-standalone"),
      join(home, "Library", "Application Support", "Keiko"),
      join(home, ".local", "opt", "Keiko"),
      join(home, ".local", "share", "keiko"),
    );
  }
  if (env.LOCALAPPDATA) {
    candidates.push(join(env.LOCALAPPDATA, "Keiko"), join(env.LOCALAPPDATA, "Programs", "Keiko"));
  }
  if (env.APPDATA) candidates.push(join(env.APPDATA, "Keiko"));
  return [...new Set(candidates)];
}

function kindOf(stats) {
  if (stats.isSymbolicLink()) return "l";
  if (stats.isDirectory()) return "d";
  return stats.isFile() ? "f" : "o";
}

function listFolder(root, lines, label) {
  const stack = [""];
  while (stack.length > 0 && lines.length < MAX_ENTRIES) {
    const relative = stack.pop();
    let names;
    try {
      names = readdirSync(join(root, relative));
    } catch {
      lines.push(`${label}\0${relative}\0unreadable`);
      continue;
    }
    for (const name of names.toSorted((left, right) => left.localeCompare(right, "en"))) {
      const child = relative === "" ? name : `${relative}/${name}`;
      const stats = lstatSync(join(root, child), { throwIfNoEntry: false });
      if (stats === undefined) continue;
      const kind = kindOf(stats);
      lines.push(`${label}\0${child}\0${kind}\0${String(stats.size)}\0${String(stats.mtimeMs)}`);
      if (kind === "d") stack.push(child);
    }
  }
}

/** A digest of the listing of every folder in `folders` that exists, and how many there were. */
export function listingDigest(folders) {
  const lines = [];
  let present = 0;
  folders.forEach((folder, index) => {
    const stats = lstatSync(folder, { throwIfNoEntry: false });
    if (stats === undefined) return;
    present += 1;
    const label = String(index);
    lines.push(`${label}\0.\0${kindOf(stats)}\0${String(stats.mtimeMs)}`);
    if (stats.isDirectory()) listFolder(folder, lines, label);
  });
  return {
    digest: createHash("sha256").update(lines.join("\n"), "utf8").digest("hex"),
    present,
    truncated: lines.length >= MAX_ENTRIES,
  };
}
