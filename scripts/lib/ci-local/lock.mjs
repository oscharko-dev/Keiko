// One local CI run at a time (docs/qa/local-ci.md). Every run plans for 90 % of the machine, so two at
// once would take more than there is, and a job that runs out of memory would look like a failed check.

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function write(path, holder) {
  writeFileSync(path, JSON.stringify(holder), { flag: "wx" });
}

/**
 * Takes the lock for `runId`. Returns the run that held it and ended without cleaning up, if there is
 * one, or throws with the reason why this run must not start.
 */
export function takeLock(path, runId, pid = process.pid) {
  const earlier = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
  if (earlier !== undefined && isAlive(earlier.pid)) {
    const hint = `If that is not a local CI run, delete ${path}.`;
    throw new Error(`another run (process ${String(earlier.pid)}) is still going. ${hint}`);
  }
  rmSync(path, { force: true });
  write(path, { pid, runId });
  return earlier?.runId;
}

export function releaseLock(path) {
  rmSync(path, { force: true });
}
