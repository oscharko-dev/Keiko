// Reads what the containers of a run uploaded (docs/qa/local-ci.md). The jobs wrote it, and a link
// anywhere in a path could name any file of this account: only a regular file that really lies where
// its name says is read.

import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

function isReallyAt(root, parts) {
  const path = join(root, ...parts);
  return existsSync(path) && realpathSync(path) === join(realpathSync(root), ...parts);
}

/** The path of the regular file `parts` below `root`, or undefined. */
export function uploadedFile(root, ...parts) {
  if (!isReallyAt(root, parts)) return undefined;
  const path = join(root, ...parts);
  return lstatSync(path).isFile() ? path : undefined;
}

/** The names in the folder `parts` below `root`; none when it is missing or no real folder. */
export function uploadedNames(root, ...parts) {
  if (!isReallyAt(root, parts)) return [];
  const path = join(root, ...parts);
  return lstatSync(path).isDirectory() ? readdirSync(path) : [];
}
