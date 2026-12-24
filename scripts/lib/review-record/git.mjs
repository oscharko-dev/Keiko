// The Git questions the review record asks (docs/qa/pre-push-review.md, "The record").
// A file's "state" is `<mode>:<blob>`, or "0" where the file does not exist.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveHostExecutable } from "../host-executable.mjs";

const ABSENT = "0";
/** Variables a hook sets, which would point Git at another repository than `cwd`. */
const REDIRECTS = /^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|NAMESPACE)$/u;

/** Runs Git in `cwd`; `text` and `values` throw when Git fails, so that nothing is read as empty. */
export function gitOf(cwd) {
  const executable = resolveHostExecutable("git", { workspaceRoot: cwd });
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !REDIRECTS.test(name)),
  );
  const run = (args, options = {}) =>
    spawnSync(executable, args, { cwd, env, maxBuffer: 2 ** 28, ...options });
  const text = (...args) => {
    const result = run(args, { encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  const values = (...args) =>
    text(...args)
      .split("\0")
      .filter(Boolean);
  return { run, text, values };
}

/** Path → the states before and after, between two commits or trees. */
export function changesBetween(git, before, after) {
  const fields = git.values("diff-tree", "-r", "-z", "--no-renames", before, after);
  const changes = new Map();
  for (let index = 0; index < fields.length; index += 2) {
    const [oldMode, newMode, oldBlob, newBlob] = fields[index].slice(1).split(" ");
    const state = (mode, blob) => (/^0+$/u.test(mode) ? ABSENT : `${mode}:${blob}`);
    changes.set(fields[index + 1], [state(oldMode, oldBlob), state(newMode, newBlob)]);
  }
  return changes;
}

/** The state of one file in a commit or tree. */
export function stateIn(git, revision, path) {
  const [entry] = git.values("ls-tree", "-z", "--full-tree", revision, "--", `:(literal)${path}`);
  if (entry === undefined) return ABSENT;
  const [mode, type, blob] = entry.split("\t", 1)[0].split(" ");
  // A folder at the path means that the file is gone.
  return type === "tree" ? ABSENT : `${mode}:${blob}`;
}

const partsOf = (state) => (state === ABSENT ? [ABSENT, ABSENT] : state.split(":"));

/** The bytes of a blob, or undefined when this clone lacks it. */
function contentOf(git, blob) {
  const result = git.run(["cat-file", "blob", blob]);
  return result.status === 0 ? result.stdout : undefined;
}

/** Three-way merge of blob contents; undefined on a conflict, a binary or a missing blob. */
function mergedBlob(git, origin, ours, theirs) {
  const folder = mkdtempSync(join(tmpdir(), "keiko-review-merge-"));
  try {
    const files = [ours, origin, theirs].map((blob, index) => {
      const content = contentOf(git, blob);
      if (content === undefined) return undefined;
      writeFileSync(join(folder, String(index)), content);
      return join(folder, String(index));
    });
    if (files.includes(undefined)) return undefined;
    const merged = git.run(["merge-file", "-p", "--quiet", ...files]);
    if (merged.status !== 0) return undefined;
    const written = git.run(["hash-object", "-w", "--stdin", "--no-filters"], {
      input: merged.stdout,
    });
    return written.status === 0 ? String(written.stdout).trim() : undefined;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** What a clean merge makes of `ours` when the file under it moved from `origin` to `theirs`. */
export function mergedState(git, origin, ours, theirs) {
  if (ours === origin) return theirs;
  if (theirs === origin || ours === theirs) return ours;
  const [[originMode, originBlob], [ourMode, ourBlob], [theirMode, theirBlob]] = [
    partsOf(origin),
    partsOf(ours),
    partsOf(theirs),
  ];
  if ([originBlob, ourBlob, theirBlob].includes(ABSENT)) return undefined;
  const blob = mergedBlob(git, originBlob, ourBlob, theirBlob);
  if (blob === undefined) return undefined;
  return `${ourMode === originMode ? theirMode : ourMode}:${blob}`;
}

/** Added plus deleted lines between two states; undefined when this clone lacks one of them. */
export function linesBetween(git, before, after) {
  // A submodule names a commit of another repository; it has no lines here.
  if ([before, after].some((state) => state.startsWith("160000:"))) return 0;
  const blobs = [before, after].map((state) => {
    if (state !== ABSENT) return partsOf(state)[1];
    return String(git.run(["hash-object", "-w", "--stdin"], { input: "" }).stdout).trim();
  });
  if (blobs[0] === blobs[1]) return 0;
  // Named options: the count must be the same in every clone, whatever its settings say.
  const how = ["--numstat", "--no-textconv", "--no-ext-diff", "--diff-algorithm=myers"];
  const result = git.run(["diff", ...how, "--end-of-options", ...blobs], { encoding: "utf8" });
  if (result.status !== 0) return undefined;
  const [added, deleted] = result.stdout.split("\t");
  // A binary file has no lines.
  return (Number(added) || 0) + (Number(deleted) || 0);
}
