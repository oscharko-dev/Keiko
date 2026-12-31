import { closeSync, readFileSync, writeFileSync } from "node:fs";
import { openSignedGitLock } from "./gitAbandonedLock.js";

/**
 * Leaves the lock file a Keiko process of an earlier system start would have left: this machine's
 * real signature with an uptime this start has not reached, so no process id decides the test.
 */
export function leaveAbandonedGitLock(path: string): void {
  closeSync(openSignedGitLock(path));
  writeFileSync(path, readFileSync(path, "utf8").replace(/\d+\n$/u, "999999999999\n"));
}
