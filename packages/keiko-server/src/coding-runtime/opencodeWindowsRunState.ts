import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openCodeDataDirectory, openCodeUndoRecordFits } from "./opencodeLaunchProfile.js";
import { openCodeRunRoot } from "./opencodeRunStateSweep.js";
import { windowsRunStateCustody, type WindowsRunStateCustody } from "./windowsHelperCopyCustody.js";

// The local marker contains no path. A copy of the state at a different location gets a different
// namespace. Check the full digest inside the private base before letting the sweep touch anything.
const MARK = /^\.undo-[0-9a-f]{32}$/u;

function refused(): never {
  throw new Error("opencode-run-state-not-owned");
}

function directory(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink()) refused();
  return true;
}

function checkMark(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size !== 0) refused();
}

function installationKey(local: string, create: boolean): string | undefined {
  if (!directory(local)) {
    if (!create) return undefined;
    mkdirSync(local, { mode: 0o700 });
  }
  const marks = readdirSync(local).filter((name) => MARK.test(name));
  if (marks.length > 1) refused();
  let mark = marks.at(0);
  if (mark === undefined) {
    if (!create) return undefined;
    mark = `.undo-${randomBytes(16).toString("hex")}`;
    writeFileSync(join(local, mark), "", { flag: "wx", mode: 0o600 });
  }
  checkMark(join(local, mark));
  return createHash("sha256")
    .update(realpathSync.native(local))
    .update("\0")
    .update(mark)
    .digest("hex");
}

function privateBase(
  custody: WindowsRunStateCustody,
  key: string,
  create: boolean,
): string | undefined {
  const parent = join(custody.profile, ".keiko");
  // 100 bits in the directory name keep a maximum run under budget on a 32-character profile.
  const base = join(parent, `o${key.slice(0, 25)}`);
  const owner = join(base, `.owner-${key}`);
  if (!directory(parent)) {
    if (!create) return undefined;
    mkdirSync(parent, { mode: 0o700 });
  }
  custody.inspect(parent);
  const fresh = !directory(base);
  if (fresh) {
    if (!create) return undefined;
    mkdirSync(base, { mode: 0o700 });
    custody.protect(base);
  }
  custody.inspect(parent, base);
  if (fresh) writeFileSync(owner, "", { flag: "wx", mode: 0o600 });
  checkMark(owner);
  return base;
}

/** Open only the installation's own base. Startup never allocates a new one. */
export function windowsRunStateForSweep(local: string): string | undefined {
  const key = installationKey(local, false);
  return key === undefined ? undefined : privateBase(windowsRunStateCustody(), key, false);
}

/** Keep an existing run in place, including the private snapshots of an earlier release. */
export function windowsRunStateBase(local: string, runId: string): string {
  const run = openCodeRunRoot(local, runId, true);
  if (openCodeUndoRecordFits(openCodeDataDirectory(run, "standalone"))) return local;
  if (directory(local) && directory(run)) return local;
  const custody = windowsRunStateCustody(runId);
  const key = installationKey(local, true);
  if (key === undefined) refused();
  const base = privateBase(custody, key, true);
  return base !== undefined && base.length < local.length ? base : local;
}
