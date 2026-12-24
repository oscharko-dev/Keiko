// Whether a review was recorded for exactly the content being pushed. It proves that the review was
// recorded, not that it was good.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { changesBetween, gitOf, mergedState, stateIn } from "./git.mjs";
import { writeRun } from "./measure.mjs";
import { isRecord, person, recordProblems, reportProblems } from "./rules.mjs";

export const NOTE = "The record proves that a review was recorded, not that it was good.";

/** A contributor whose work the maintainers review before it reaches `dev`: a hint, never red. */
const CONTRIBUTORS = Object.freeze(["144935017+HendrikD2005@users.noreply.github.com"]);

/** The folder of this branch's records: inside `.git`, so that it never changes what it describes. */
export function recordFolder(git, env = process.env) {
  if (env.KEIKO_REVIEW_DIR) return env.KEIKO_REVIEW_DIR;
  const common = git.text("rev-parse", "--path-format=absolute", "--git-common-dir");
  const named = git.run(["symbolic-ref", "--quiet", "--short", "HEAD"], { encoding: "utf8" });
  const branch = named.status === 0 ? named.stdout.trim() : "detached";
  return join(common, "keiko-review", branch.replaceAll("/", "__"));
}

/** The record files of the folder; an unreadable one is a problem, never skipped. */
export function readRecords(folder) {
  const names = existsSync(folder) ? readdirSync(folder).filter((n) => n.endsWith(".json")) : [];
  const ordered = names.toSorted((a, b) => a.localeCompare(b, "en"));
  return ordered.map((name) => {
    try {
      const record = JSON.parse(readFileSync(join(folder, name), "utf8"));
      return isRecord(record) ? { name, record } : { name };
    } catch {
      return { name };
    }
  });
}

/** Path → the recorded changes `[from, to, base]` of every round. */
export function readChanges(records) {
  const changes = new Map();
  const parts = records.flatMap(({ record }) =>
    record.rounds.flatMap((round) => [
      ...round.parts.map((part) => part.files),
      round.generated ?? {},
    ]),
  );
  for (const [path, states] of parts.flatMap((files) => Object.entries(files))) {
    changes.set(path, [...(changes.get(path) ?? []), states]);
  }
  return changes;
}

/**
 * Whether reviewed steps lead to `head` on top of `base`. A step applies to a state that was
 * reached; a state reached over an older base also counts as what a clean merge makes of it.
 */
function isReviewed(git, steps, { base, head }) {
  const bases = [...new Set([base, ...steps.map(([, , under]) => under)])];
  const reached = new Map();
  const queue = [];
  const reach = (state, under) => {
    const key = `${state} ${under}`;
    if (state === undefined || reached.has(key)) return;
    reached.set(key, state);
    queue.push([state, under]);
  };
  for (const under of bases) reach(under, under);
  // The loop also takes what is appended while it runs.
  for (const [state, under] of queue) {
    for (const [from, to, next] of steps) if (from === state) reach(to, next);
    for (const next of bases) reach(mergedState(git, under, state, next), next);
  }
  return reached.has(`${head} ${base}`);
}

/** The record this clone writes; the others came with a bundle. */
export const OWN = "record.json";

function checkProblems({ name, record }, folder, base) {
  return (record.mergeChecks ?? [])
    .filter((check) => check?.base === base)
    .map(({ reader, report }) =>
      [
        ...(typeof reader === "string" && reader.trim() ? [] : ["has no reader"]),
        ...(person(reader) === person(record.author) ? ["was read by the author"] : []),
        ...reportProblems(folder, report, []),
      ].map((problem) => `${name}: the merge check ${problem}`),
    );
}

/**
 * `dev` moved under a round: a reader has to have checked the change against the merged tree. A
 * check of this clone reads everything that would be pushed; one that came with a bundle counts
 * for the rounds of its own record only.
 */
export function mergeProblems(folder, records, base) {
  const moved = records.filter(({ record }) => record.rounds.some((round) => round.base !== base));
  const complete = (entry) => checkProblems(entry, folder, base).some((list) => list.length === 0);
  if (records.some((entry) => entry.name === OWN && complete(entry))) return [];
  const open = moved.filter((entry) => !complete(entry));
  if (open.length === 0) return [];
  const found = records.flatMap((entry) => checkProblems(entry, folder, base)).flat();
  const missing = `dev moved after a round: no merge check for dev at ${base.slice(0, 12)}`;
  return found.length > 0 ? found : [missing];
}

/** The paths whose pushed content no recorded step leads to. */
export function unreadPaths(git, records, pushed) {
  const changes = readChanges(records);
  return [...pushed].filter(
    ([path, [before, after]]) =>
      !isReviewed(git, changes.get(path) ?? [], { base: before, head: after }),
  );
}

/** Every problem that keeps the record from covering `base`..HEAD; empty when nothing does. */
export function reviewProblems({ cwd, base, env = process.env, warn = console.log }) {
  const git = gitOf(cwd);
  const pushed = changesBetween(git, base, "HEAD");
  if (pushed.size === 0) return [];
  const folder = recordFolder(git, env);
  const found = readRecords(folder);
  if (found.length === 0) return [`there is no review record in ${folder}`];
  const broken = found.filter(({ record }) => record === undefined);
  const records = found.filter(({ record }) => record !== undefined);
  const context = {
    git,
    folder,
    head: (path) => stateIn(git, "HEAD", path),
    onDev: (path) => stateIn(git, base, path),
  };
  const problems = broken.map(({ name }) => `${name} is not a readable review record`);
  for (const { name, record } of records) {
    problems.push(...recordProblems(context, record).map((problem) => `${name}: ${problem}`));
  }
  problems.push(
    ...unreadPaths(git, records, pushed).map(([p]) => `${p}: what is pushed was not read`),
    ...mergeProblems(folder, records, base),
  );
  const unwritten = writeRun({ cwd, git, env, base, pushed, records, problems });
  if (unwritten !== undefined) warn(unwritten);
  return problems;
}

function isContributor(git, contributors) {
  const email = git.run(["config", "user.email"], { encoding: "utf8" });
  return email.status === 0 && contributors.includes(email.stdout.trim());
}

/** A check that cannot run says so in a sentence; it is never green. */
function safely(judge) {
  try {
    return judge();
  } catch (error) {
    return [`the review record cannot be judged: ${String(error.message)}`];
  }
}

/** The result of the check, in the shape the quick check reports. */
export function judgeReview({ cwd, base, env = process.env, contributors = CONTRIBUTORS }) {
  const started = Date.now();
  const problems = safely(() => reviewProblems({ cwd, base, env }));
  const hint = problems.length > 0 && isContributor(gitOf(cwd), contributors);
  const lines = problems.slice(0, 20).map((problem) => `  ${problem}`);
  if (problems.length > 20) lines.push(`  and ${String(problems.length - 20)} more`);
  const help = "How to record it: docs/qa/pre-push-review.md, section The record.";
  return {
    code: problems.length === 0 || hint ? 0 : 1,
    hint: hint ? ["Hint: no complete review record.", ...lines, help].join("\n") : undefined,
    output: [...lines, help].join("\n"),
    ms: Date.now() - started,
  };
}
