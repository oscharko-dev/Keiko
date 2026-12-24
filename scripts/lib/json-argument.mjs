// The JSON file a command-line check reads from its one argument (#4519).
//
// A report or evidence check names its input as `argv[2]`. A missing argument is a usage error
// (exit code 2) and an unreadable, invalid or misplaced file a failure (exit code 1), each reported
// on one `<name>: FAIL` line, so every such check fails the same way.
//
// The argument is untrusted: a check reads only a `.json` file whose canonical path lies in the
// working directory, the home folder or the temporary folder, never a file elsewhere that a crafted
// argument or a link points at (SonarCloud jssecurity:S8707).

import { lstatSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

import { readJsonFile } from "./json.mjs";

/**
 * The canonical permitted folders. A filesystem root is none of them: a working directory of `/`,
 * as in a container, would otherwise admit every `.json` file on the machine.
 */
export function permittedRoots(folders = [process.cwd(), homedir(), tmpdir()]) {
  return folders.map((folder) => realpathSync(folder)).filter((root) => root !== parse(root).root);
}

/**
 * The canonical path of `file` when it is a `.json` file inside one of `roots` (canonical paths),
 * or undefined. A missing file throws, as reading it would.
 */
export function permittedJsonPath(file, roots = permittedRoots()) {
  const candidate = realpathSync(resolve(file));
  if (!candidate.endsWith(".json")) return undefined;
  return insidePermittedRoot(candidate, roots);
}

/**
 * The canonical path of `directory` when it is a folder strictly inside one of `roots` (canonical
 * paths), or undefined. A missing folder throws, as listing it would.
 */
export function permittedDirectoryPath(directory, roots = permittedRoots()) {
  // Containment is decided before the path is inspected any further.
  const candidate = insidePermittedRoot(realpathSync(resolve(directory)), roots);
  if (candidate === undefined || !statSync(candidate).isDirectory()) return undefined;
  return candidate;
}

/**
 * The canonical path of a file or folder that may still have to be created, when it lies strictly
 * inside one of `roots` (canonical paths), or undefined. The part that exists decides where it is, and
 * nothing is inspected before that; a link that leads nowhere throws, because writing would follow it.
 */
export function permittedNewPath(path, roots = permittedRoots()) {
  const { existing, missing } = deepestExisting(resolve(path));
  const candidate = insidePermittedRoot(join(existing, ...missing), roots);
  if (candidate === undefined || missing.length === 0) return candidate;
  // `realpathSync` reports a link that leads nowhere like a name that does not exist. Only the first
  // missing part can be one: everything after it lies in a folder that is not there.
  const first = missing.slice(1).reduce((part) => dirname(part), candidate);
  if (lstatSync(first, { throwIfNoEntry: false }) === undefined) return candidate;
  throw new Error(`ENOENT: the link leads nowhere, '${first}'`);
}

/** The canonical path of the deepest part of `path` that exists, and the names missing below it. */
function deepestExisting(path) {
  const missing = [];
  for (let part = path; ; part = dirname(part)) {
    try {
      return { existing: realpathSync(part), missing };
    } catch (error) {
      // A drive that does not exist is its own parent.
      if (error.code !== "ENOENT" || dirname(part) === part) throw error;
      missing.unshift(basename(part));
    }
  }
}

function insidePermittedRoot(candidate, roots) {
  // `relative` holds for any root, the filesystem root included: a path inside it never climbs out
  // through `..` and is never absolute (another drive on Windows), and the root itself is excluded.
  for (const root of roots) {
    const inside = relative(root, candidate);
    const climbs = inside === ".." || inside.startsWith(`..${sep}`);
    if (inside !== "" && !climbs && !isAbsolute(inside)) return candidate;
  }
  return undefined;
}

/**
 * Reads the JSON file named by `argv[2]`. Returns `{ value }` with the parsed content, or
 * `{ exitCode }` after reporting why it could not.
 */
export function readJsonArgument(argv, io, { name, input }) {
  const file = argv[2];
  if (file === undefined || file === "") {
    io.error(`${name}: FAIL usage: node scripts/${name}.mjs <${input}.json>`);
    return { exitCode: 2 };
  }
  try {
    const path = permittedJsonPath(file);
    if (path === undefined) {
      io.error(
        `${name}: FAIL the ${input} must be a .json file in the working directory, the home folder or the temporary folder`,
      );
      return { exitCode: 1 };
    }
    return { value: readJsonFile(path) };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    io.error(`${name}: FAIL the ${input} could not be read (${detail})`);
    return { exitCode: 1 };
  }
}
