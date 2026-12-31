import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  rmSync,
  writeSync,
} from "node:fs";
import { createHash } from "node:crypto";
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
 * Git holds it: Keiko therefore signs the locks it creates, and releases only a lock that carries
 * its own signature and whose process is proved gone. Every other lock, Git's own and an unsigned
 * one, stays untouched whatever its age.
 */
const SIGNATURE = "keiko-git-lock 1";
const MAX_SIGNATURE_BYTES = 256;
const SIGNED = /^keiko-git-lock 1 ([0-9a-f]{64}) (\d{1,10}) (\d{1,12})\n$/u;
// Uptimes are whole seconds and some systems derive them from the clock: only a clear step back
// says that the machine was restarted.
const RESTART_MARGIN_SECONDS = 60;

/** What the proof reads from the system; a test supplies its own. */
export interface GitLockSystem {
  /** Which process ids are comparable: this machine, its system and its process namespace. */
  readonly machine: string;
  readonly pid: number;
  readonly uptimeSeconds: () => number;
  /** False only when the system says that no process has this id. */
  readonly processExists: (pid: number) => boolean;
}

// Process ids of another namespace (a container, a second WSL distribution) or of another system on
// the same machine (WSL beside Windows) say nothing here.
function processNamespace(): string {
  if (platform() !== "linux") return "";
  try {
    return readlinkSync("/proc/self/ns/pid");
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

let currentSystem: GitLockSystem | undefined;

function nodeLockSystem(): GitLockSystem {
  currentSystem ??= {
    machine: createHash("sha256")
      .update(JSON.stringify([platform(), hostname(), processNamespace()]))
      .digest("hex"),
    pid: process.pid,
    uptimeSeconds: uptime,
    processExists,
  };
  return currentSystem;
}

/**
 * Creates one of Git's lock files exclusively and signs it, so that a later start can prove it
 * abandoned. An existing lock is the `EEXIST` failure of its creation; a lock that cannot be signed
 * (a full disk) is taken back, because it could never be released after a crash.
 */
export function openSignedGitLock(path: string, system: GitLockSystem = nodeLockSystem()): number {
  const descriptor = openSync(
    path,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const seconds = String(Math.floor(system.uptimeSeconds()));
    writeSync(descriptor, `${SIGNATURE} ${system.machine} ${String(system.pid)} ${seconds}\n`, 0);
    return descriptor;
  } catch (error) {
    closeSync(descriptor);
    rmSync(path, { force: true });
    throw error;
  }
}

/**
 * The directory that holds `refs/heads`: the repository's own gitdir, or the common directory a
 * linked worktree's gitdir (`<repo>/.git/worktrees/<name>`) shares.
 */
export function branchRefsBase(gitdir: string): string {
  return basename(dirname(gitdir)) === "worktrees" ? dirname(dirname(gitdir)) : gitdir;
}

function readSignature(path: string): string | undefined {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_SIGNATURE_BYTES) return undefined;
    const buffer = Buffer.alloc(MAX_SIGNATURE_BYTES);
    return buffer.toString("latin1", 0, readSync(descriptor, buffer, 0, buffer.length, 0));
  } finally {
    closeSync(descriptor);
  }
}

function provedAbandoned(path: string, system: GitLockSystem): boolean {
  // Only a regular file is opened: opening a FIFO would wait for a writer.
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile() !== true) return false;
  const signed = SIGNED.exec(readSignature(path) ?? "");
  if (signed?.[1] !== system.machine) return false;
  const pid = Number(signed[2]);
  if (system.uptimeSeconds() + RESTART_MARGIN_SECONDS < Number(signed[3])) return true;
  return pid !== system.pid && !system.processExists(pid);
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
    if (!provedAbandoned(path, system)) return false;
    rmSync(path);
    return true;
  } finally {
    closeSync(descriptor);
    rmSync(guard, { force: true });
  }
}

function releaseAbandonedLock(path: string, system: GitLockSystem): boolean {
  try {
    return provedAbandoned(path, system) && releaseUnderGuard(path, system);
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
