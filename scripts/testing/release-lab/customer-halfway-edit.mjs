// One edit of several files that stops halfway: the last file is refused after the others were
// written, and another program holds the first one, so Keiko cannot put that one back. The person had
// typed into it and committed nothing. Whatever Keiko does then, their text stays on the disk: after
// the run, after the next start and after the next read.
import { Buffer } from "node:buffer";
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createRepository } from "../qualify-coding-workbench-customer-shape.mjs";
import {
  changeset,
  closedCode,
  commit,
  digestOf,
  readCall,
  resultCode,
  toolCall,
  withoutPaths,
  workingFiles,
} from "./customer-coding-task.mjs";

// Two files would do. The ones between them give the other program the time to catch the first.
const PARTS = Array.from({ length: 20 }, (_, index) => `src/part-${String(index + 10)}.js`);
const [FIRST, LAST] = [PARTS[0], PARTS.at(-1)];
const [FROM, TO] = ['"old"', '"changed by the edit"'];
const TYPED = "// Typed by the person and not committed.\n";
// Keiko tidies up a moment after a run and after a start; nobody announces the end of that.
const TIDIED_MS = 5_000;

const originalOf = (file) =>
  `${file === FIRST ? TYPED : ""}export const name = "${basename(file, ".js")}";\nexport const state = ${FROM};\n`;

export function addParts(root) {
  mkdirSync(join(root, "src"));
  for (const file of PARTS) {
    writeFileSync(join(root, file), originalOf(file).replace(TYPED, ""));
  }
  commit(root, ["src"], "Add the parts");
}

export const typeIntoFirst = (root) => writeFileSync(join(root, FIRST), originalOf(FIRST));

/** One edit of all files. The run may end with the answer, before the model hears of it. */
export function halfwayEditPlan(root) {
  const plan = { mayAsk: () => false, outcome: undefined };
  let asked = false;
  plan.next = (result) => {
    if (asked) {
      plan.outcome = { status: closedCode(result?.status), reason: resultCode(result) };
      return undefined;
    }
    asked = true;
    const edits = PARTS.map((file) => ({ file, oldString: FROM, newString: TO }));
    const files = PARTS.map((file) => ({ file, expectedContentHash: digestOf(root, file) }));
    return toolCall(changeset(edits, files));
  };
  return plan;
}

export function readFirstPlan() {
  const plan = { mayAsk: () => false, outcome: undefined };
  let asked = false;
  plan.next = (result) => {
    if (asked) {
      plan.outcome = { read: typeof result?.read?.digest === "string" };
      return undefined;
    }
    asked = true;
    return toolCall(readCall(FIRST));
  };
  return plan;
}

const text = (file) => readFileSync(file, "utf8");

/** Whether the person's text is still somewhere in the project, under whatever name. */
export function originalExists(root) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => !file.slice(root.length).split(/[\\/]/u).includes(".git"))
    .some((file) => text(file) === originalOf(FIRST));
}

/** Which files the edit left changed, by position, so that the order of putting back shows. */
export const changedParts = (root) =>
  PARTS.filter((file) => text(join(root, file)) !== originalOf(file)).map((file) =>
    PARTS.indexOf(file),
  );

/** The first moment at which the person's text was gone, if any. */
const LOST = Object.freeze({
  afterRun: "original-lost-after-the-run",
  afterRestart: "original-lost-after-a-restart",
  afterRead: "original-lost-after-a-read",
});

/** Only the held file may stay changed, and Keiko has to say so; nothing hinders the other ones. */
function toldDefect(said, changed) {
  if (changed.some((index) => index !== 0)) return "others-not-put-back";
  if (said === changed.length > 0) return undefined;
  return said ? "wrong-reason" : "damage-not-reported";
}

/**
 * `refusal` is the reason in Keiko's own log. A text lost by a refused edit counts whatever else went
 * wrong; an edit that nobody hindered replaces it as asked.
 */
export function halfwayVerdict({ caught, outcome, refusal, exists, changed, read }) {
  const done = outcome?.status === "completed";
  const reason = outcome?.reason ?? refusal;
  if (!caught && (done || reason === undefined)) return "not-measured";
  const lost = Object.keys(LOST).find((moment) => exists[moment] === false);
  if (lost !== undefined) return LOST[lost];
  return caught ? answerDefect(done, reason, changed, read) : "not-measured";
}

function answerDefect(done, reason, changed, read) {
  if (done) return "reported-as-done";
  if (reason === undefined) return "answer-not-measured";
  const told = toldDefect(reason === "EDIT_ROLLBACK_INCOMPLETE", changed);
  if (told !== undefined) return told;
  return read === true ? undefined : "read-not-measured";
}

async function stopHalfway(bench, root, project, facts) {
  const holders = [];
  const holding = async (holder) => {
    holders.push(await holder);
    return holders.at(-1);
  };
  try {
    await holding(bench.holdOpen(join(root, LAST), "ReadWrite"));
    const size = Buffer.byteLength(originalOf(FIRST));
    const first = await holding(bench.catchChanged(join(root, FIRST), size, 300_000));
    const plan = halfwayEditPlan(root);
    try {
      Object.assign(facts, await bench.run(project, "Change the state of every part.", plan));
    } finally {
      // Also when the run broke: the files say what it did until then.
      facts.outcome = plan.outcome;
      await bench.wait(TIDIED_MS);
      facts.exists.afterRun = originalExists(root);
      facts.changed = changedParts(root);
      facts.leftBehind = workingFiles(root);
    }
    await bench.restart(async () => {
      await first.release(true);
      await holders[0].release();
    });
  } finally {
    // Also when the run or the restart broke. Both files have to have been held, or nothing was hindered.
    const held = [];
    for (const holder of holders) held.push(await holder.release(true));
    facts.caught = held.length === 2 && held.every(Boolean);
  }
}

/** `select` opens the project in one way of working and answers the folder that is edited there. */
async function halfwayIn(bench, folder, select, facts) {
  createRepository(folder, `https://code.example.invalid/team/${basename(folder)}.git`);
  addParts(folder);
  const project = realpathSync(folder);
  const root = realpathSync(await select(project));
  typeIntoFirst(root);
  await stopHalfway(bench, root, project, facts);
  await bench.wait(TIDIED_MS);
  facts.exists.afterRestart = originalExists(root);
  await select(project);
  const plan = readFirstPlan();
  await bench.run(project, "Read the first part.", plan);
  await bench.wait(TIDIED_MS);
  facts.exists.afterRead = originalExists(root);
  facts.read = plan.outcome?.read;
}

export const isLost = (defect) => Object.values(LOST).some((lost) => defect?.endsWith(lost));

/** A lost text first, then what else is wrong, and last what nobody could measure. */
export function worstHalfway(found) {
  const wrong = Object.entries(found).filter(([, defect]) => defect !== undefined);
  const rank = ([, defect]) => (isLost(defect) ? 0 : defect.endsWith("not-measured") ? 2 : 1);
  const [worst] = wrong.sort((one, other) => rank(one) - rank(other));
  return worst === undefined ? undefined : `file-${worst.join("-")}`;
}

/** In the person's own folder and in a worktree; what failed on the way keeps what was seen before. */
export async function editStoppedHalfway(bench, parent) {
  const ways = { "halfway-local": bench.local, "halfway-worktree": bench.worktree };
  const found = {};
  for (const [name, select] of Object.entries(ways)) {
    const facts = { caught: false, exists: {}, changed: [] };
    try {
      await halfwayIn(bench, join(parent, name), select, facts);
    } catch (error) {
      const reason = `${error.name} ${error.code ?? ""} ${error.message}`;
      facts.failure = withoutPaths(reason).slice(0, 200);
    }
    found[name] = halfwayVerdict(facts);
    process.stdout.write(`${JSON.stringify({ state: name, ...facts })}\n`);
    process.stdout.write(`file state ${name}: ${found[name] ?? "as expected"}\n`);
  }
  return worstHalfway(found);
}
