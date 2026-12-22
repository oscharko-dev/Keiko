// One edit of several files that stops halfway: the last file is refused after the others were
// written, and another program holds the first one, so Keiko cannot put that one back. The person had
// typed into it and committed nothing. Whatever Keiko does then, their text stays on the disk: after
// the run, after the next start and after the next read.
import { Buffer } from "node:buffer";
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createRepository } from "../qualify-coding-workbench-customer-shape.mjs";
import {
  changeset,
  closedCode,
  commit,
  digestOf,
  readCall,
  resultCode,
  withoutPaths,
  workingFiles,
} from "./customer-coding-task.mjs";
import { catchChanged, holdOpen } from "./windows-file-identity.mjs";

// Two files would do. The ones between them give the other program the time to catch the first.
const PARTS = Array.from({ length: 20 }, (_, index) => `parts/part-${String(index + 10)}.js`);
const [FIRST, LAST] = [PARTS[0], PARTS.at(-1)];
const [FROM, TO] = ['"old"', '"changed by the edit"'];
const TYPED = "// Typed by the person and not committed.\n";
// Keiko tidies up a moment after a run and after a start; nobody announces the end of that.
const TIDIED_MS = 5_000;

const originalOf = (file) =>
  `${file === FIRST ? TYPED : ""}export const name = "${basename(file, ".js")}";\nexport const state = ${FROM};\n`;

export function addParts(root) {
  mkdirSync(join(root, "parts"));
  for (const file of PARTS) {
    writeFileSync(join(root, file), originalOf(file).replace(TYPED, ""));
  }
  commit(root, ["parts"], "Add the parts");
}

export const typeIntoFirst = (root) => writeFileSync(join(root, FIRST), originalOf(FIRST));

/** One edit of all files; the answer is noted, and a missing one means "not measured". */
export function halfwayEditPlan(root) {
  const plan = { mayAsk: () => false, outcome: undefined };
  let asked = false;
  plan.next = (result) => {
    if (asked) {
      plan.outcome = { status: closedCode(result?.status), reason: resultCode(result) };
      return undefined;
    }
    asked = true;
    return changeset(
      PARTS.map((file) => ({ file, oldString: FROM, newString: TO })),
      PARTS.map((file) => ({ file, expectedContentHash: digestOf(root, file) })),
    );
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
    return readCall(FIRST);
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

export function halfwayVerdict({ caught, outcome, exists, changed, read }) {
  if (!caught || outcome?.status === undefined) return "not-measured";
  const lost = Object.keys(LOST).find((moment) => exists[moment] === false);
  if (lost !== undefined) return LOST[lost];
  if (outcome.status === "completed") return "reported-as-done";
  // Only the held file may stay changed; the rest has nothing that hinders putting it back.
  if (changed.some((index) => index !== 0)) return "others-not-put-back";
  const said = outcome.reason === "EDIT_ROLLBACK_INCOMPLETE";
  if (said !== changed.length > 0) return said ? "wrong-reason" : "damage-not-reported";
  return read === true ? undefined : "read-not-measured";
}

async function stopHalfway(bench, root, project) {
  const last = await holdOpen(join(root, LAST), "ReadWrite");
  const first = await catchChanged(
    join(root, FIRST),
    Buffer.byteLength(originalOf(FIRST)),
    300_000,
  );
  const exists = {};
  try {
    const plan = halfwayEditPlan(root);
    const run = await bench.run(project, "Change the state of every part.", plan);
    await sleep(TIDIED_MS);
    exists.afterRun = originalExists(root);
    const [changed, leftBehind] = [changedParts(root), workingFiles(root)];
    let caught = false;
    await bench.restart(async () => {
      caught = await first.release(true);
      await last.release();
    });
    return { run, outcome: plan.outcome, caught, changed, leftBehind, exists };
  } finally {
    await first.release(true);
    await last.release();
  }
}

/** `select` opens the project in one way of working and answers the folder that is edited there. */
async function halfwayIn(bench, name, folder, select) {
  createRepository(folder, `https://code.example.invalid/team/${name}.git`);
  addParts(folder);
  const project = realpathSync(folder);
  const root = realpathSync(await select(project));
  typeIntoFirst(root);
  const facts = await stopHalfway(bench, root, project);
  await sleep(TIDIED_MS);
  facts.exists.afterRestart = originalExists(root);
  await select(project);
  const plan = readFirstPlan();
  await bench.run(project, "Read the first part.", plan);
  await sleep(TIDIED_MS);
  facts.exists.afterRead = originalExists(root);
  facts.read = plan.outcome?.read;
  process.stdout.write(`${JSON.stringify({ state: name, ...facts })}\n`);
  return halfwayVerdict(facts);
}

/** In the person's own folder and in a worktree; answers the first defect, and prints both. */
export async function editStoppedHalfway(bench, parent) {
  const ways = { "halfway-local": bench.local, "halfway-worktree": bench.worktree };
  const defects = [];
  for (const [name, select] of Object.entries(ways)) {
    let found;
    try {
      found = await halfwayIn(bench, name, join(parent, name), select);
    } catch (error) {
      const reason = withoutPaths(`${error.name} ${error.code ?? ""} ${error.message}`);
      process.stdout.write(`file state ${name}: ${reason.slice(0, 200)}\n`);
      found = "not-measured";
    }
    process.stdout.write(`file state ${name}: ${found ?? "as expected"}\n`);
    if (found !== undefined) defects.push(`file-${name}-${found}`);
  }
  return defects[0];
}
