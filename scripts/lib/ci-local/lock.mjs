// One local CI run at a time in a work directory (docs/qa/local-ci.md). Every run plans for 90 % of the
// machine, so two at once would take more than there is, and a job that runs out of memory would look like
// a failed check. The lock also remembers what a killed run could not remove.

import { linkSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function readHolder(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const message = `${path} cannot be read (${error.message}). Delete it if no run is going.`;
    throw new Error(message, { cause: error });
  }
}

/** Puts a complete file at `path`, or returns false when there is one already. */
function place(path, holder) {
  const draft = `${path}.${holder.runId}`;
  writeFileSync(draft, JSON.stringify(holder));
  try {
    linkSync(draft, path);
    return true;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return false;
  } finally {
    rmSync(draft, { force: true });
  }
}

/** Takes the ended run's lock away. Another run can have done that and taken its own meanwhile. */
function removeEnded(path, ended, runId) {
  const aside = `${path}.${runId}.old`;
  renameSync(path, aside);
  const found = readHolder(aside);
  if (found.runId !== ended.runId) renameSync(aside, path);
  rmSync(aside, { force: true });
  return found.runId === ended.runId;
}

function refuse(path, pid) {
  const hint = `If that is not a local CI run, delete ${path}.`;
  throw new Error(`another run (process ${String(pid)}) is still going. ${hint}`);
}

/**
 * Takes the lock for `runId`. Returns the runs that ended without removing what they created, or throws
 * with the reason why this run must not start. They stay in the lock until it is released.
 */
export function takeLock(path, runId, pid = process.pid) {
  if (place(path, { pid, runId, leftovers: [] })) return [];
  const ended = readHolder(path);
  if (isAlive(ended.pid)) refuse(path, ended.pid);
  const leftovers = [...ended.leftovers, ended.runId];
  if (!removeEnded(path, ended, runId) || !place(path, { pid, runId, leftovers })) {
    refuse(path, readHolder(path).pid);
  }
  return leftovers;
}

/** Only when everything is removed: a lock that stays tells the next run what to remove. */
export function releaseLock(path) {
  rmSync(path, { force: true });
}
