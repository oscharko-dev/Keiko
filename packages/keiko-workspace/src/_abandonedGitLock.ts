import { closeSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { keepGitLockRecordsIn, openSignedGitLock } from "./gitAbandonedLock.js";

/**
 * Leaves the lock file a Keiko process of an earlier system start would have left: a real record and
 * signature with an uptime this start has not reached, so no process id decides the test. The
 * records live beside the lock, in the test's own Git directory.
 */
export function leaveAbandonedGitLock(path: string): void {
  keepGitLockRecordsIn(join(dirname(path), "keiko-lock-records"));
  closeSync(openSignedGitLock(path));
  writeFileSync(path, readFileSync(path, "utf8").replace(/\d+\n$/u, "999999999999\n"));
}
