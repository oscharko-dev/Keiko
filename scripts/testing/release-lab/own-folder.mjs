// The person's own folder beside a task that works in a worktree. They have an unsaved change in the
// very file the task edits, so a task that lands in their folder cannot stay unseen.
import { execFileSync } from "node:child_process";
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

const git = (root, ...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" });

/** The files byte for byte, and what Git holds of the folder: its branch, commit and staged change. */
function state(root) {
  const facts = digests(root);
  facts.set("(branch)", git(root, "rev-parse", "--symbolic-full-name", "HEAD"));
  facts.set("(commit)", git(root, "rev-parse", "HEAD"));
  facts.set("(staged)", git(root, "diff", "--cached"));
  return facts;
}

/** Makes the person's change; the answer compares the folder with this moment. */
export function ownWork(root, file) {
  appendFileSync(join(root, file), OWN_LINE);
  const before = state(root);
  return () => {
    const now = state(root);
    const names = new Set([...before.keys(), ...now.keys()]);
    return {
      changed: [...names].filter((name) => before.get(name) !== now.get(name)).sort(),
      ownChangeKept:
        now.has(file) && readFileSync(join(root, file), "utf8").includes(OWN_LINE.trim()),
    };
  };
}
