// The person's own folder beside a task that works in a worktree. They have an unsaved change in the
// very file the task edits, so a task that lands in their folder cannot stay unseen.
import { createHash } from "node:crypto";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const OWN_LINE = "// The person's own change, not committed yet.\n";
const IGNORED = /^\.git(?:[\\/]|$)|\.keiko-lab-neighbour$/u;

function digests(root) {
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .filter((name) => !IGNORED.test(name));
  return new Map(
    files.map((name) => [
      name.replaceAll("\\", "/"),
      createHash("sha256")
        .update(readFileSync(join(root, name)))
        .digest("hex"),
    ]),
  );
}

/** Makes the person's change; the answer compares the folder with this moment, byte for byte. */
export function ownWork(root, file) {
  appendFileSync(join(root, file), OWN_LINE);
  const before = digests(root);
  return () => {
    const now = digests(root);
    const names = new Set([...before.keys(), ...now.keys()]);
    return {
      changed: [...names].filter((name) => before.get(name) !== now.get(name)).sort(),
      ownChangeKept: now.has(file) && readFileSync(join(root, file), "utf8").endsWith(OWN_LINE),
    };
  };
}
