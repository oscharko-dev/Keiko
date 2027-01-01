import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { hostname, platform, uptime } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { nodeWorkspaceFs, type WorkspaceFs } from "./fs.js";
import { resolveGitStateDirectory } from "./gitHistory.js";

/**
 * Locks a crashed Keiko left behind.
 *
 * Keiko holds Git's own lock files (`index.lock`, `HEAD.lock`, `<branch>.lock`) while it proves and
 * writes. A process that dies in that moment leaves the file, and Git refuses every later write. A
 * lock file says nothing about its holder, so its age or an open-file scan can never prove that no
 * Git holds it: Keiko therefore signs the locks it creates and keeps a record of each one in its own
 * state folder. It releases only a lock whose signature names such a record and whose process is
 * proved gone. The record is what makes a process id comparable: another computer on a shared drive,
 * even one with the same name, holds a lock this state folder does not know. Every other lock, Git's
 * own and an unsigned one, stays untouched whatever its age.
 */
const SIGNATURE = "keiko-git-lock 1";
const MAX_SIGNATURE_BYTES = 256;
const SIGNED = /^keiko-git-lock 1 ([0-9a-f-]{36}) ([0-9a-f]{64}) (\d{1,10}) (\d{1,12})\n$/u;
// Uptimes are whole seconds and some systems derive them from the clock: only a clear step back
// says that the machine was restarted.
const RESTART_MARGIN_SECONDS = 60;

/** What the proof reads from the system; a test supplies its own. */
export interface GitLockSystem {
  /** Keiko's own folder with one record per held lock; without one no lock is signed or released. */
  readonly records: string | undefined;
  /** Which process ids are comparable: this machine, its system and its process namespace. */
  readonly machine: string;
  readonly pid: number;
  readonly uptimeSeconds: () => number;
  /** False only when the system says that no process has this id. */
  readonly processExists: (pid: number) => boolean;
  /** Makes a second name for a file, all at once; a test supplies its own. */
  readonly link?: ((from: string, to: string) => void) | undefined;
  /** Removes the private file behind a lock and says whether it is gone; a test supplies its own. */
  readonly remove?: ((path: string) => boolean) | undefined;
}

// Some container images have none; host name, namespace and the record folder still tell them apart.
function linuxMachineId(): string {
  return existsSync("/etc/machine-id") ? readFileSync("/etc/machine-id", "utf8").trim() : "";
}

// Process ids of another namespace (a container, a second WSL distribution) or of another system on
// the same machine (WSL beside Windows) say nothing here.
function processNamespace(): string {
  if (platform() !== "linux") return "";
  try {
    // The namespace of the host itself has the same number on every computer; its id tells them apart.
    return linuxMachineId() + readlinkSync("/proc/self/ns/pid");
  } catch {
    // Without the namespace no other lock is comparable; the process id keeps the value distinct.
    return `unknown-${String(process.pid)}`;
  }
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

let recordFolder: string | undefined;
let machineDigest: string | undefined;
/** The record of each lock this process holds, by the lock's descriptor. */
const heldRecords = new Map<number, string>();

/** Names Keiko's own state folder for the lock records; the server calls it when it starts. */
export function keepGitLockRecordsIn(folder: string | undefined): void {
  recordFolder = folder;
}

function nodeLockSystem(): GitLockSystem {
  machineDigest ??= createHash("sha256")
    .update(JSON.stringify([platform(), hostname(), processNamespace()]))
    .digest("hex");
  return {
    records: recordFolder,
    machine: machineDigest,
    pid: process.pid,
    uptimeSeconds: uptime,
    processExists,
  };
}

/**
 * Creates one of Git's lock files exclusively and signed, so that a later start can prove it
 * abandoned. The signature is written to a private file first and the lock appears as a hard link to
 * it: a Keiko that dies at any moment leaves either no lock or a signed one. An existing lock is the
 * `EEXIST` failure of its creation. Without a state folder, or when the record cannot be written, the
 * lock is as good as Git's own, only nobody ever releases it for a holder that crashed.
 */
export function openSignedGitLock(path: string, system: GitLockSystem = nodeLockSystem()): number {
  if (system.records === undefined) return createFile(path);
  let record: string;
  try {
    record = prepareRecord(system.records);
  } catch {
    // The lock itself holds; without its signature it is only never released after a crash.
    const descriptor = createFile(path);
    warnUnsigned();
    return descriptor;
  }
  try {
    const descriptor = publishSignedLock(path, signatureOf(record, system), record, system);
    heldRecords.set(descriptor, record);
    return descriptor;
  } catch (error) {
    // A lock that could not be taken back keeps its record, so the next start releases it.
    if (!lockNamesRecord(path, basename(record))) discard(record);
    throw error;
  }
}

function createFile(path: string): number {
  return openSync(
    path,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
}

function warnUnsigned(): void {
  process.emitWarning("A Git lock could not be signed", { code: "KEIKO_GIT_LOCK_UNSIGNED" });
}

function prepareRecord(records: string): string {
  if (lstatSync(records, { throwIfNoEntry: false }) === undefined)
    mkdirSync(records, { mode: 0o700 });
  const record = join(records, randomUUID());
  writeFileSync(record, "", { flag: "wx", mode: 0o600 });
  return record;
}

function signatureOf(record: string, system: GitLockSystem): string {
  const facts = [
    basename(record),
    system.machine,
    String(system.pid),
    String(Math.floor(system.uptimeSeconds())),
  ];
  return `${SIGNATURE} ${facts.join(" ")}\n`;
}

/** The private file a lock is linked from; Git never reads a name ending in `.lock` as a branch. */
function stagedLockPath(path: string, id: string): string {
  return join(dirname(path), `.keiko-${id}.lock`);
}

function publishSignedLock(
  path: string,
  signature: string,
  record: string,
  system: GitLockSystem,
): number {
  const staged = stagedLockPath(path, basename(record));
  let linked: boolean;
  let single: boolean;
  try {
    writeFileSync(staged, signature, { flag: "wx", mode: 0o600 });
    linked = linkUnlessUnsupported(staged, path, system.link ?? linkSync);
  } finally {
    single = (system.remove ?? discard)(staged);
  }
  if (!linked) return createAndSign(path, signature);
  if (single) return openOwnLock(path);
  // With a second name the holder could not prove the lock its own when it releases it.
  discard(path);
  throw new Error("git-lock-second-name-stayed");
}

// Windows refuses to remove a file for the moment another program, such as a virus scanner, reads it.
function discard(path: string): boolean {
  try {
    rmSync(path, { force: true, recursive: true, maxRetries: 4, retryDelay: 20 });
    return true;
  } catch {
    return false;
  }
}

// A lock that is this process's own is taken back when a step after its creation fails.
function openOwnLock(path: string): number {
  try {
    return openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW);
  } catch (error) {
    discard(path);
    throw error;
  }
}

function createAndSign(path: string, signature: string): number {
  const descriptor = createFile(path);
  try {
    writeSync(descriptor, signature, 0);
    return descriptor;
  } catch (error) {
    closeSync(descriptor);
    discard(path);
    throw error;
  }
}

/** Whether the lock at `path` names this record; one that cannot be read may still do so. */
function lockNamesRecord(path: string, id: string): boolean {
  if (!regularFile(path)) return false;
  try {
    return SIGNED.exec(readLockFile(path)?.text ?? "")?.[1] === id;
  } catch {
    return true;
  }
}

// A drive without hard links (exFAT, some network shares) still gets a signed lock, only not in one
// step: a crash in the instant between creating and signing it leaves an unsigned one.
function linkUnlessUnsupported(
  from: string,
  to: string,
  link: (from: string, to: string) => void,
): boolean {
  try {
    link(from, to);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
    return false;
  }
}

/**
 * Ends the record of a lock its holder released; called in the same synchronous step as the close,
 * before the descriptor's number can name another lock. A record that stays is an empty private
 * file that names no lock any more. A lock its holder could not remove (`lockStayed`) keeps its
 * record, so the next start of Keiko releases it.
 */
export function forgetGitLock(descriptor: number, lockStayed = false): void {
  const record = heldRecords.get(descriptor);
  if (record === undefined) return;
  heldRecords.delete(descriptor);
  if (lockStayed) return;
  try {
    rmSync(record, { force: true });
  } catch {
    process.emitWarning("A Git lock record was not removed", {
      code: "KEIKO_GIT_LOCK_RECORD_LEFT",
    });
  }
}

/**
 * The directory that holds `refs/heads`: the repository's own gitdir, or the common directory a
 * linked worktree's gitdir (`<repo>/.git/worktrees/<name>`) shares.
 */
export function branchRefsBase(gitdir: string): string {
  return basename(dirname(gitdir)) === "worktrees" ? dirname(dirname(gitdir)) : gitdir;
}

interface LockFile {
  readonly text: string;
  readonly names: number;
}

function readLockFile(path: string): LockFile | undefined {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > MAX_SIGNATURE_BYTES) return undefined;
    const buffer = Buffer.alloc(MAX_SIGNATURE_BYTES);
    const length = readSync(descriptor, buffer, 0, buffer.length, 0);
    return { text: buffer.toString("latin1", 0, length), names: stat.nlink };
  } finally {
    closeSync(descriptor);
  }
}

/** Id, process and uptime a lock file names when this machine signed it. */
function signedFacts(
  path: string,
  system: GitLockSystem,
): { readonly id: string; readonly pid: number; readonly uptime: number } | undefined {
  const file = readLockFile(path);
  const [, id, machine, pid, signedAt] = SIGNED.exec(file?.text ?? "") ?? [];
  if (file === undefined || id === undefined || machine !== system.machine) return undefined;
  // The only other name the file may have is the one its holder linked it from and had no time to
  // remove.
  if (file.names !== (regularFile(stagedLockPath(path, id)) ? 2 : 1)) return undefined;
  return { id, pid: Number(pid), uptime: Number(signedAt) };
}

/** The record of the lock at `path` when its holder is proved gone, otherwise `undefined`. */
function abandonedRecord(path: string, system: GitLockSystem): string | undefined {
  // Only a regular file is opened: opening a FIFO would wait for a writer.
  if (system.records === undefined || !regularFile(path)) return undefined;
  const signed = signedFacts(path, system);
  if (signed === undefined) return undefined;
  const record = join(system.records, signed.id);
  if (!regularFile(record)) return undefined;
  return holderGone(signed.pid, signed.uptime, system) ? record : undefined;
}

function holderGone(pid: number, signedAtUptime: number, system: GitLockSystem): boolean {
  if (system.uptimeSeconds() + RESTART_MARGIN_SECONDS < signedAtUptime) return true;
  return pid !== system.pid && !system.processExists(pid);
}

function regularFile(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

// Two Keikos may find the same abandoned lock. Without a guard the slower one could remove the lock
// the faster one took meanwhile, so the proof is repeated and the file removed under an exclusive
// guard file. Its name ends in `.lock`, which Git never reads as a branch. A guard that stayed only
// ends the automatic release; the person is then told how to release the lock.
function releaseUnderGuard(path: string, system: GitLockSystem): boolean {
  const guard = `${path}.keiko.lock`;
  const descriptor = openSync(
    guard,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const record = abandonedRecord(path, system);
    if (record === undefined) return false;
    rmSync(stagedLockPath(path, basename(record)), { force: true });
    rmSync(path);
    rmSync(record, { force: true });
    return true;
  } finally {
    closeSync(descriptor);
    rmSync(guard, { force: true });
  }
}

function releaseAbandonedLock(path: string, system: GitLockSystem): boolean {
  try {
    return abandonedRecord(path, system) !== undefined && releaseUnderGuard(path, system);
  } catch {
    // A lock that cannot be read or removed stays, and the write that follows reports it as held.
    return false;
  }
}

function currentBranch(gitdir: string): readonly string[] {
  try {
    const name = /^ref: refs\/heads\/(\S+)\n$/u.exec(readFileSync(join(gitdir, "HEAD"), "utf8"));
    return name?.[1] === undefined ? [] : [name[1]];
  } catch {
    return [];
  }
}

function branchLocks(gitdir: string, branches: readonly string[]): readonly string[] {
  const heads = join(branchRefsBase(gitdir), "refs", "heads");
  return [...new Set(branches)]
    .map((branch) => join(heads, `${branch}.lock`))
    .filter((path) => !relative(heads, path).startsWith(".."));
}

/**
 * Releases the locks of this checkout that a dead Keiko process left (its index, its HEAD, the
 * current branch and each named one) and answers how many. Called before Keiko starts a Git write;
 * a checkout without a Git directory has none.
 */
export function releaseAbandonedGitLocks(
  workspaceRoot: string,
  options: {
    readonly fs?: WorkspaceFs | undefined;
    readonly branches?: readonly string[] | undefined;
    readonly system?: GitLockSystem | undefined;
  } = {},
): number {
  let gitdir: string | undefined;
  try {
    gitdir = resolveGitStateDirectory(options.fs ?? nodeWorkspaceFs, workspaceRoot)?.path;
  } catch {
    // The write that follows resolves the same directory and reports why it cannot.
    return 0;
  }
  if (gitdir === undefined) return 0;
  const branches = [...currentBranch(gitdir), ...(options.branches ?? [])];
  const locks = [
    join(gitdir, "index.lock"),
    join(gitdir, "HEAD.lock"),
    ...branchLocks(gitdir, branches),
  ];
  const system = options.system ?? nodeLockSystem();
  return locks.filter((path) => releaseAbandonedLock(path, system)).length;
}
