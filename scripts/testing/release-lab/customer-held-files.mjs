// Files a person has in a state that hinders an edit: open in another program, read-only, or on a
// drive without hard links. Every state is a project of its own; its edit may be refused, but the file
// stays whole, nothing of Keiko stays beside it, and the next edit works once the hindrance is gone.
import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createRepository } from "../qualify-coding-workbench-customer-shape.mjs";
import {
  addCodingProject,
  endedEditVerdict,
  heldFileVerdict,
  isWholeAfterEdit,
  lateHoldVerdict,
  SOURCE,
  withoutPaths,
  workingFiles,
} from "./customer-coding-task.mjs";
import { catchOpen, holdOpen } from "./windows-file-identity.mjs";

const RETAINED = ".keiko-remove.*.tmp";
const NEW_FILE = ".sum.js.keiko-write.*.tmp";

/**
 * Lets go a moment after Keiko's first working file appears beside the held one. Counted from the
 * request instead, a slow start would have freed the file before Keiko ever touched it. An answer
 * that came first ends the wait, and the file was then held all the time.
 */
export async function letGoAfterFirstTouch(root, hold, releaseAfterMs, answered) {
  while (workingFiles(root).length === 0) {
    if (answered()) return false;
    await sleep(5);
  }
  await sleep(releaseAfterMs);
  return hold.release();
}

/** Open from before the edit until after its answer. */
const keptOpen = (sharing) => async (repository, edit) => {
  const hold = await holdOpen(join(repository, SOURCE), sharing);
  try {
    const first = await edit(repository);
    return { ...first, held: await hold.release() };
  } finally {
    await hold.release();
  }
};

const releasedAfter = (sharing, releaseAfterMs) => async (repository, edit) => {
  const hold = await holdOpen(join(repository, SOURCE), sharing);
  try {
    let letGo = Promise.resolve(false);
    const first = await edit(repository, (answered) => {
      letGo = letGoAfterFirstTouch(repository, hold, releaseAfterMs, answered);
    });
    return { ...first, held: await letGo };
  } finally {
    await hold.release();
  }
};

const readOnly = async (repository, edit) => {
  const file = join(repository, SOURCE);
  chmodSync(file, 0o444);
  try {
    return { ...(await edit(repository)), held: true };
  } finally {
    chmodSync(file, 0o666);
  }
};

/** Opened by a scanner the moment Keiko's own working file appears, and free again after a while. */
const caughtOpen = (pattern, holdMs) => async (repository, edit) => {
  const hold = await catchOpen(join(repository, dirname(SOURCE)), pattern, holdMs);
  try {
    const first = await edit(repository);
    return { ...first, held: await hold.release() };
  } finally {
    await hold.release(true);
  }
};

/** As above, and Keiko ends before the file is free, so only its next start can clear it away. */
const caughtUntilRestart = (pattern) => async (repository, edit, restart) => {
  const hold = await catchOpen(join(repository, dirname(SOURCE)), pattern, 100_000);
  try {
    const first = await edit(repository);
    let held = false;
    await restart(async () => {
      held = await hold.release(true);
    });
    return { ...first, held };
  } finally {
    await hold.release(true);
  }
};

/**
 * Keiko ends the moment its working file for the original appears, so between two steps of one
 * change. The other program keeps that file open meanwhile, or the next step could be over already.
 */
const endedBetweenSteps = (pattern) => async (repository, edit, restart) => {
  const before = readFileSync(join(repository, SOURCE), "utf8");
  const hold = await catchOpen(join(repository, dirname(SOURCE)), pattern, 100_000);
  try {
    let answered = () => false;
    const watch = (isAnswered) => (answered = isAnswered);
    // The request goes down with the server it was sent to.
    const editing = edit(repository, watch).catch(() => undefined);
    const caught = await Promise.race([hold.caught, editing.then(() => false)]);
    const between = caught && !answered(); // The kill follows in the same turn.
    let atTheEnd = [];
    await restart(async () => {
      atTheEnd = workingFiles(repository);
      await hold.release(true);
    }, true);
    await editing;
    return {
      held: between && atTheEnd.length > 0,
      atTheEnd,
      whole: isWholeAfterEdit(before, readFileSync(join(repository, SOURCE), "utf8")),
    };
  } finally {
    await hold.release(true);
  }
};

const judged =
  (staysHeld) =>
  ({ first, later }) =>
    heldFileVerdict(first, later, staysHeld);

const STATES = {
  "sharing-everything": { hinder: keptOpen("ReadWrite, Delete"), verdict: judged(true) },
  "refusing-delete": { hinder: keptOpen("ReadWrite"), verdict: judged(true) },
  "letting-go": { hinder: releasedAfter("ReadWrite", 1_000), verdict: judged(false) },
  // Longer than anybody waits for a file, so a clean refusal is as right as a finished edit.
  "letting-go-late": { hinder: releasedAfter("ReadWrite", 5_000), verdict: judged(true) },
  "read-only": { hinder: readOnly, verdict: judged(true) },
  "caught-original": { hinder: caughtOpen(RETAINED, 2_000), verdict: lateHoldVerdict },
  "caught-new-file": { hinder: caughtOpen(NEW_FILE, 2_000), verdict: lateHoldVerdict },
  "caught-until-restart": { hinder: caughtUntilRestart(RETAINED), verdict: lateHoldVerdict },
  "ended-between-steps": { hinder: endedBetweenSteps(RETAINED), verdict: endedEditVerdict },
};

/** A person tries again once the hindrance is gone. */
async function editAgain(bench, repository) {
  try {
    return await bench.edit(repository);
  } catch (error) {
    return { run: error.name };
  }
}

function createProject(folder) {
  createRepository(folder, "https://code.example.invalid/team/held-file.git");
  addCodingProject(folder);
  return realpathSync(folder);
}

async function editInState(bench, name, folder, { hinder, verdict }) {
  try {
    const repository = createProject(folder);
    await bench.select(repository);
    const first = await hinder(repository, bench.edit, bench.restart);
    const leftBehind = workingFiles(repository);
    // A restart in between ended the selection together with the session.
    await bench.select(repository);
    const later = await editAgain(bench, repository);
    const remaining = workingFiles(repository);
    const facts = { first, leftBehind, later, remaining };
    process.stdout.write(`${JSON.stringify({ state: name, ...facts })}\n`);
    return verdict(facts);
  } catch (error) {
    const reason = withoutPaths(`${error.name} ${error.code ?? ""} ${error.message}`).slice(0, 200);
    process.stdout.write(`file state ${name}: ${reason}\n`);
    return "not-measured";
  }
}

/**
 * Edits a file in each state; answers the first defect, and every outcome is printed. `bench.edit`
 * runs one edit, `bench.restart` ends Keiko (at once when asked so), lets the caller act and starts
 * it again.
 */
export async function editHinderedFiles(bench, parent) {
  let defect;
  for (const [name, state] of Object.entries(STATES)) {
    const found = await editInState(bench, name, join(parent, `held-${name}`), state);
    process.stdout.write(`file state ${name}: ${found ?? "as expected"}\n`);
    if (found !== undefined) defect ??= `file-${name}-${found}`;
  }
  return defect;
}

/**
 * The same edit on a drive that knows no hard links. Printed, never judged: whether Keiko has to
 * change files there at all is open. Git asks everybody to name such a folder as safe first, and
 * Keiko's own Git reads no such setting, so already the choice of the folder may be refused.
 */
export async function editWithoutHardLinks(bench, drive) {
  if (!drive) {
    process.stdout.write("drive without hard links: not available on this machine\n");
    return;
  }
  const folder = join(drive, "held-no-hard-links");
  const safe = folder.replaceAll("\\", "/");
  try {
    // This account has no HOME, and without one Git takes the folder of Windows.
    execFileSync("git", ["config", "--global", "--add", "safe.directory", safe], {
      env: { ...process.env, HOME: homedir() },
    });
  } catch (error) {
    process.stdout.write(`drive without hard links: not measured, git ${error.code ?? "failed"}\n`);
    return;
  }
  const unhindered = async (repository, edit) => ({ ...(await edit(repository)), held: true });
  const state = { hinder: unhindered, verdict: judged(false) };
  const found = await editInState(bench, "no-hard-links", folder, state);
  process.stdout.write(`drive without hard links: ${found ?? "as expected"}, not judged\n`);
}
