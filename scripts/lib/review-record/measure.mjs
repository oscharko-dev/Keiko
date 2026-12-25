// What a later look at the procedure needs from every run (docs/qa/pre-push-review.md, "Version and
// measurement"): which definition judged which content, what it cost and what it found. The tool
// writes it, nobody from memory.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { linesBetween } from "./git.mjs";
import { kindOf } from "./rules.mjs";

/** The frozen procedure. A change of its page is a new version, with the reason in the page. */
export const DEFINITION = Object.freeze({
  id: "keiko-prepush-reviewer",
  version: 4,
  model: "claude-sonnet-5-6",
  page: "docs/qa/pre-push-review.md",
});

/** The page's digest as this checkout holds it, so that a run names the text it was done with. */
export function definitionOf(cwd) {
  const page = join(cwd, DEFINITION.page);
  const text = existsSync(page) ? readFileSync(page) : undefined;
  const digest = text && createHash("sha256").update(text).digest("hex");
  return { ...DEFINITION, digest: digest ?? null };
}

/** Changed files and lines of the pushed content, by kind. */
function sizeOf(git, pushed) {
  const size = {};
  for (const [path, [before, after]] of pushed) {
    const kind = kindOf(path);
    size[kind] ??= { files: 0, lines: 0 };
    size[kind].files += 1;
    size[kind].lines += linesBetween(git, before, after) ?? 0;
  }
  return size;
}

/** Written beside and renamed over, so that a write that fails leaves the earlier file whole. */
export function writeWhole(file, text) {
  const next = `${file}.${String(process.pid)}.tmp`;
  try {
    writeFileSync(next, text);
    renameSync(next, file);
  } finally {
    rmSync(next, { force: true });
  }
}

function escapedBefore(file) {
  if (!existsSync(file)) return [];
  const { escaped } = JSON.parse(readFileSync(file, "utf8"));
  if (escaped === undefined) return [];
  if (!Array.isArray(escaped)) throw new Error(`${file}: "escaped" is not a list`);
  return escaped;
}

/** The versions the rounds were planned with; `null` for a round that names none. */
function versionsRead(records) {
  const rounds = records.flatMap(({ record }) => record.rounds);
  return [...new Set(rounds.map((round) => round.definition?.version ?? null))];
}

/** Where the runs are kept: beside the records of all branches, unless the environment says else. */
function runFolder(git, env) {
  if (env.KEIKO_REVIEW_RUNS) return env.KEIKO_REVIEW_RUNS;
  const common = git.text("rev-parse", "--path-format=absolute", "--git-common-dir");
  return join(common, "keiko-review-runs");
}

/**
 * Writes the run for this head. `escaped` is for what reviewers outside found later (CodeRabbit, CI,
 * a test day, a customer); a new run for the same head keeps it.
 */
export function writeRun(run) {
  try {
    store(run);
    return undefined;
  } catch (error) {
    // The run is a measurement: that it cannot be kept changes no verdict, and nothing is lost.
    return `The run of this check was not written; an earlier one is unchanged: ${String(error.message)}`;
  }
}

function store({ cwd, git, env, base, pushed, records, problems }) {
  const folder = runFolder(git, env);
  const head = git.text("rev-parse", "HEAD");
  const file = join(folder, `${head.slice(0, 12)}.json`);
  const run = {
    definition: definitionOf(cwd),
    readWith: versionsRead(records),
    head,
    base,
    at: new Date().toISOString(),
    complete: problems.length === 0,
    openProblems: problems.length,
    size: sizeOf(git, pushed),
    records: records.map(({ record }) => record),
    escaped: escapedBefore(file),
  };
  mkdirSync(folder, { recursive: true });
  writeWhole(file, `${JSON.stringify(run, undefined, 2)}\n`);
}
