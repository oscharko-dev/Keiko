import { createHash, randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ServerDiagnosticSink } from "../diagnostics-log.js";
import { WINDOWS_UNDO_DIRECTORY } from "../keiko-data-folders.js";
import { openCodeDataDirectory, openCodeUndoRecordFits } from "./opencodeLaunchProfile.js";
import {
  openCodeRunRoot,
  recordRunStateBaseFailure,
  sweepOrphanedOpenCodeRunState,
} from "./opencodeRunStateSweep.js";
import { windowsRunStateCustody, type WindowsRunStateCustody } from "./windowsHelperCopyCustody.js";

// The local marker contains no path. A copy of the state at a different location gets a different
// namespace. Check the full digest inside the private base before letting the sweep touch anything.
const LEGACY_LENGTH = 23;
const INSTALLATION_LENGTH = 8;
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

interface Installation {
  readonly marker: string;
  readonly key: string;
}

function installation(local: string, create: boolean): Installation | undefined {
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
  const key = createHash("sha256")
    .update(realpathSync.native(local))
    .update("\0")
    .update(mark)
    .digest("hex");
  return { marker: join(local, mark), key };
}

interface PrivateBase extends Installation {
  readonly base: string;
  readonly owner: string;
}

function reserveParent(parent: string, create: boolean, custody: WindowsRunStateCustody): boolean {
  if (!directory(parent)) {
    if (!create) return false;
    mkdirSync(parent, { mode: 0o700 });
    custody.protect(parent);
  }
  custody.inspect(parent);
  return true;
}

// Each independent 40-bit slice fits in eight base-36 digits, even for a 35-unit profile.
function shortName(key: string, offset: number): string {
  return Number.parseInt(key.slice(offset, offset + 10), 16)
    .toString(36)
    .padStart(INSTALLATION_LENGTH, "0");
}

function candidates(key: string): readonly string[] {
  return [shortName(key, 0), shortName(key, 10)];
}

function ownerKey(base: string): string {
  const owners = readdirSync(base).filter((entry) => entry.startsWith(".owner-"));
  const [mark] = owners;
  if (owners.length !== 1 || mark === undefined || !/^\.owner-[0-9a-f]{64}$/u.test(mark)) {
    return refused();
  }
  checkMark(join(base, mark));
  return mark.slice(".owner-".length);
}

function existingBase(
  parent: string,
  binding: Installation,
  custody: WindowsRunStateCustody,
): PrivateBase | undefined {
  const { key } = binding;
  // Look up both short names before creating either. A collision can disappear between launches.
  for (const name of [key.slice(0, LEGACY_LENGTH), ...candidates(key)]) {
    const base = join(parent, name);
    if (!directory(base)) continue;
    custody.inspect(parent, base);
    const digest = ownerKey(base);
    if (digest === key) return { ...binding, base, owner: join(base, `.owner-${key}`) };
    if (!candidates(digest).includes(name)) refused();
  }
  return undefined;
}

function privateBase(local: string, runId?: string): PrivateBase | undefined {
  const create = runId !== undefined;
  const existing = installation(local, false);
  if (!create && existing === undefined) return undefined;
  const custody = windowsRunStateCustody(runId);
  const parent = join(custody.localAppData, WINDOWS_UNDO_DIRECTORY);
  if (create && parent.length + 1 + INSTALLATION_LENGTH >= local.length) return undefined;
  const binding = existing ?? installation(local, true) ?? refused();
  if (!reserveParent(parent, create, custody)) return undefined;
  const owned = existingBase(parent, binding, custody);
  if (owned !== undefined || !create) return owned;

  return allocateBase(parent, binding, custody);
}

function allocateBase(
  parent: string,
  binding: Installation,
  custody: WindowsRunStateCustody,
): PrivateBase {
  const base = candidates(binding.key)
    .map((name) => join(parent, name))
    .find((path) => !directory(path));
  if (base === undefined) return refused();
  mkdirSync(base, { mode: 0o700 });
  custody.protect(base);
  custody.inspect(parent, base);
  const owner = join(base, `.owner-${binding.key}`);
  writeFileSync(owner, "", { flag: "wx", mode: 0o600 });
  checkMark(owner);
  return { ...binding, base, owner };
}

/** Open only the installation's own base. Startup never allocates a new one. */
export function windowsRunStateForSweep(local: string): string | undefined {
  return privateBase(local)?.base;
}

/** Keep an existing run in place, including the private snapshots of an earlier release. */
export function windowsRunStateBase(local: string, runId: string): string {
  const run = openCodeRunRoot(local, runId, true);
  if (openCodeUndoRecordFits(openCodeDataDirectory(run, "standalone"))) return local;
  if (directory(local) && directory(run)) return local;
  const owned = privateBase(local, runId);
  return owned?.base ?? local;
}

/** Startup retains live runs. Offline maintenance enters only under the UI lifecycle guard. */
export function sweepWindowsRunState(
  local: string,
  isRetained: (runId: string) => boolean,
  diagnostics?: ServerDiagnosticSink,
): void {
  const owned = privateBase(local);
  if (owned !== undefined) sweepOwnedBase(local, owned, isRetained, diagnostics);
}

function sweepOwnedBase(
  local: string,
  owned: PrivateBase,
  isRetained: (runId: string) => boolean,
  diagnostics?: ServerDiagnosticSink,
): void {
  const { base, owner, marker } = owned;
  const counts = sweepOrphanedOpenCodeRunState({
    stateBaseRoot: base,
    isRetained,
    diagnostics,
    shortNamesOnly: true,
  });
  if (counts.failed > 0 || counts.skipped > 0) refused();
  if (counts.retained > 0) return;
  // No recursive removal of the installation or its shared parent. A foreign file, a changed
  // binding or a redirect must leave the evidence needed to retry in place.
  const confirmed = privateBase(local);
  if (confirmed?.base !== base || confirmed.owner !== owner || confirmed.marker !== marker)
    refused();
  if (readdirSync(base).length !== 1) refused();
  unlinkSync(owner);
  rmdirSync(base);
  checkMark(marker);
  unlinkSync(marker);
}

/** The state-scoped CLI never enumerates the account or receives an external deletion target. */
export function cleanOfflineWindowsUndo(ui: string, dryRun: boolean): boolean {
  try {
    if (!directory(ui)) return false;
    const local = join(realpathSync.native(ui), "oc");
    const owned = privateBase(local);
    if (owned === undefined) return false;
    if (!dryRun) {
      sweepOwnedBase(local, owned, () => false);
      if (readdirSync(local).length === 0) rmdirSync(local);
    }
    return true;
  } catch (error) {
    recordRunStateBaseFailure(undefined, error);
    return refused();
  }
}
