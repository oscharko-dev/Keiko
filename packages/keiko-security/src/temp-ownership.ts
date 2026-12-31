import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertSafeArtifactAncestors } from "./fs-hardening.js";
import { unwiredSecurityLogSink } from "./log-port.js";
import {
  inspectWindowsOwnerPrivateFiles,
  windowsOwnerPrivateDirectoryVerdict,
} from "./windows-owner-private.js";
import { currentProcessId, isProcessId, processLiveness } from "./process-scope.js";

// The journal is outside scratch AND workspace-selected state. Children can
// write their HOME and cwd. A marker there would give them deletion authority.
const scratchName = /^(?:keiko-git-[\w-]{22}|keiko-[a-z-]+(?:\d+-)?[a-zA-Z\d]{6})$/u;
const proofName = /^[0-9a-f]{64}$/u;
const ownerList = /^[1-9]\d*(?:-[1-9]\d*)*$/u;

// A receipt is named `<scratch folder>.<proof>.<owner processes>`; none of the three holds a dot.
function receiptParts(name: string): readonly [string, string, string] | undefined {
  const [scratch, digest, owners, ...rest] = name.split(".");
  if (scratch === undefined || digest === undefined || owners === undefined) return undefined;
  const valid = scratchName.test(scratch) && proofName.test(digest) && ownerList.test(owners);
  return valid && rest.length === 0 ? [scratch, digest, owners] : undefined;
}
interface Journal {
  readonly directory: string;
  readonly id: string;
  readonly parent: string;
}

interface Lease {
  readonly path: string;
  readonly identity: string;
  readonly owners: string;
  readonly receipt: string;
}
let journal: Journal | undefined;
const leases = new Map<string, Lease>();

function requirePrivatePermissions(uid: bigint, mode: bigint): void {
  const account = process.geteuid?.();
  if (account === undefined || uid !== BigInt(account) || (mode & 0o077n) !== 0n)
    throw new Error("Temporary storage is not private");
}

function privateEntry(path: string, directory: boolean): string {
  const stat = lstatSync(path, { bigint: true });
  // lstat reports a link as neither a plain file nor a directory.
  const allowed = directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n;
  if (!allowed) throw new Error("Invalid temporary storage type");
  if (process.platform !== "win32") requirePrivatePermissions(stat.uid, stat.mode);
  if (stat.ino === 0n || stat.birthtimeNs <= 0n)
    throw new Error("Temporary storage identity unavailable");
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.uid].join(":");
}

function directoryId(path: string): string {
  assertSafeArtifactAncestors(path, "manifest");
  const id = privateEntry(path, true);
  if (process.platform === "win32" && relative(realpathSync.native(path), resolve(path)) !== "")
    throw new Error("Unexpected temporary directory redirection");
  return id;
}

function proof(storage: Journal, leaf: string, id: string, owners: string): string {
  const parent = lstatSync(storage.parent, { bigint: true });
  return createHash("sha256")
    .update([storage.id, leaf, parent.dev, parent.ino, id, owners].join(":"))
    .digest("hex");
}

// These increments are the failure evidence sent to process.started. Failure
// to prove one candidate must never stop recovery of the rest.
function recordRecoveryFailure(result: Recovery): Recovery {
  result.failed++;
  return result;
}

let deferredHandoffs = 0;
function recordUnverifiedHandoff(): void {
  deferredHandoffs++;
}

/** Aggregate only. A handoff error happens after startup and leaves the child running. */
export function tempHandoffFailures(): number {
  return deferredHandoffs;
}

interface Recovery {
  removed: number;
  retained: number;
  failed: number;
}

function checkJournal(storage: Journal): void {
  if (directoryId(storage.directory) !== storage.id) throw new Error("Temporary journal changed");
}

// A detached macOS command leads its own group. Even if the leader
// exited, a surviving worker can still be using its directories.
function ownerGone(pid: number, index: number): boolean {
  if (!isProcessId(pid) || processLiveness(pid) !== "dead") return false;
  if (index === 0 || process.platform !== "darwin") return true;
  try {
    process.kill(-pid, 0);
    return false;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return true;
    throw error;
  }
}

function inspect(storage: Journal, name: string): string | undefined {
  checkJournal(storage);
  const parts = receiptParts(name);
  if (parts === undefined) return undefined;
  const [scratch, digest, owners] = parts;
  const receipt = join(storage.directory, name);
  privateEntry(receipt, false);
  // The first owner is the group leader, so `ownerGone` reads the position as well.
  if (!owners.split("-").every((owner, index) => ownerGone(Number(owner), index))) return undefined;
  const source = join(storage.parent, scratch);
  const held = join(storage.directory, name + ".held");
  const path = lstatSync(held, { throwIfNoEntry: false }) === undefined ? source : held;
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
    unlinkSync(receipt);
    return undefined;
  }
  const id = directoryId(path);
  return proof(storage, scratch, id, owners) === digest ? path : undefined;
}

function openedDirectoryId(root: string): bigint {
  const stat = lstatSync(root, { bigint: true });
  if (!stat.isDirectory() || stat.ino === 0n)
    throw new Error("Unexpected temporary directory link");
  return stat.ino;
}

// Never use a recursive force remover here. Even a private tree may
// contain a junction, a mounted volume, hard links or tool-created links.
function emptyDirectory(root: string, device: bigint): void {
  const identity = openedDirectoryId(root);
  for (const name of readdirSync(root)) {
    if (openedDirectoryId(root) !== identity) throw new Error("Temporary storage changed");
    assertSafeArtifactAncestors(join(root, name), "manifest");
    const path = join(root, name);
    const entry = lstatSync(path, { bigint: true });
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      unlinkSync(path);
      continue;
    }
    if (
      entry.dev !== device ||
      (process.platform === "win32" && relative(realpathSync.native(path), path) !== "")
    )
      throw new Error("Temporary storage crosses a filesystem boundary");
    emptyDirectory(path, device);
  }
  if (openedDirectoryId(root) !== identity) throw new Error("Temporary storage changed");
  rmdirSync(root);
}

// Claim under the private journal before traversal. An interrupted or
// Windows-locked removal is retried in place from the same receipt. A
// cross-volume rename is refused, never approximated with a copy.
function recover(storage: Journal, name: string, result: Recovery): void {
  if (receiptParts(name) === undefined) return;
  const source = inspect(storage, name);
  if (!source) {
    result.retained++;
    return;
  }
  const held = join(storage.directory, name + ".held");
  checkJournal(storage);
  if (source !== held) renameSync(source, held);
  if (inspect(storage, name) !== held) throw new Error("Temporary storage changed");
  emptyDirectory(held, lstatSync(held, { bigint: true }).dev);
  checkJournal(storage);
  unlinkSync(join(storage.directory, name));
  result.removed++;
}

function sweep(storage: Journal, prefix = ""): Recovery {
  const result = { removed: 0, retained: 0, failed: 0 };
  try {
    checkJournal(storage);
    for (const entry of readdirSync(storage.directory)) {
      if (!entry.startsWith(prefix)) continue;
      try {
        recover(storage, entry, result);
      } catch {
        recordRecoveryFailure(result);
      }
    }
  } catch {
    recordRecoveryFailure(result);
  }
  return result;
}

// Use the OS account, never the project's cwd, dotenv or configurable state root.
function requirePrivateJournal(directory: string): void {
  if (process.platform !== "win32") return;
  const report = inspectWindowsOwnerPrivateFiles([directory], {
    securityLogSink: unwiredSecurityLogSink(),
  });
  const [facts] = report.files;
  const identity = lstatSync(directory, { bigint: true });
  if (
    !facts ||
    windowsOwnerPrivateDirectoryVerdict(facts, report.principal, identity).kind !== "owner-private"
  )
    throw new Error("Unverified temporary journal permissions");
}

export function startTempRecovery(profile?: string): Recovery {
  journal = undefined;
  leases.clear();
  try {
    const home = profile ?? userInfo().homedir;
    if (!isAbsolute(home)) throw new Error("Missing local profile");
    const directory = join(resolve(home), ".keiko-temp-owners-v1");
    assertSafeArtifactAncestors(directory, "manifest");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const storage = {
      directory,
      id: directoryId(directory),
      parent: realpathSync.native(tmpdir()),
    };
    requirePrivateJournal(directory);
    journal = storage;
    return sweep(storage);
  } catch {
    return recordRecoveryFailure({ removed: 0, retained: 0, failed: 0 });
  }
}

// Retry refused npm removals also on the next Windows step.
export function sweepNpmCopies(parent: string): Recovery {
  if (journal && resolve(parent) === resolve(tmpdir())) return sweep(journal, "keiko-step-npm-");
  return { removed: 0, retained: 0, failed: 0 };
}

function record(
  storage: Journal,
  path: string,
  owners: string,
  identity = directoryId(path),
): void {
  checkJournal(storage);
  const leaf = basename(path);
  const name = [leaf, proof(storage, leaf, identity, owners), owners].join(".");
  const receipt = join(storage.directory, name);
  writeFileSync(receipt, "", { flag: "wx", mode: 0o600 });
  leases.set(path, { path, identity, owners, receipt });
}

export function makeTempDirectory(prefix: string, parent = tmpdir()): string {
  return registerTempDirectory(mkdtempSync(join(parent, prefix)));
}

export function makeGitSocketDirectory(path: string): void {
  mkdirSync(path, { mode: 0o700 });
  registerTempDirectory(path);
}

function registerTempDirectory(path: string): string {
  if (journal === undefined || resolve(dirname(path)) !== resolve(tmpdir())) return path;
  try {
    if (realpathSync.native(dirname(path)) !== journal.parent)
      throw new Error("Temporary parent changed");
    const canonical = join(journal.parent, basename(path));
    if (directoryId(path) !== directoryId(canonical))
      throw new Error("Temporary allocation changed");
    if (leases.size >= 32) pruneReleasedDirectories();
    record(journal, canonical, String(currentProcessId()));
    return path;
  } catch (error) {
    rmdirSync(path);
    throw error;
  }
}

export function prepareTempDirectory<T>(
  prefix: string,
  prepare: (path: string) => T,
  parent = tmpdir(),
): T {
  const path = makeTempDirectory(prefix, parent);
  try {
    return prepare(path);
  } catch (error) {
    rmSync(path, { recursive: true, force: true });
    forgetTempDirectory(path);
    throw error;
  }
}

// Callers already remove scratch through a mixture of synchronous, asynchronous
// and identity-checked disposers. Retire the corresponding empty receipts in
// small batches during long sessions without changing their retry semantics.
function pruneReleasedDirectories(): void {
  for (const lease of leases.values()) {
    if (lstatSync(lease.path, { throwIfNoEntry: false }) === undefined)
      forgetTempDirectory(lease.path);
  }
}

function lookup(path: string): Lease | undefined {
  if (!journal || !leases.size) return undefined;
  const candidate =
    !isAbsolute(path) && path.includes("=") ? path.slice(path.indexOf("=") + 1) : path;
  const absolute = resolve(candidate);
  const suffix = relative(resolve(tmpdir()), absolute);
  const key = !suffix.startsWith("..") ? join(journal.parent, suffix) : absolute;
  const leaf = relative(journal.parent, key).split(sep)[0];
  return leaf ? leases.get(join(journal.parent, leaf)) : undefined;
}

// Withdraw permission BEFORE handing scratch to another process. A crash in
// spawn or an unobservable PID leaves no permission to reap. PID reuse can
// only delay collection. Callers with an unbounded process tree can withhold
// permission until their existing containment checks release the directory.
export function lendTempDirectories(
  paths: readonly (string | undefined)[],
): (pid: number | undefined) => void {
  const borrowed: Lease[] = [];
  const storage = journal;
  if (storage && leases.size !== 0) {
    for (const path of paths) {
      if (!path?.includes("keiko-")) continue;
      const lease = lookup(path);
      if (!lease) continue;
      checkJournal(storage);
      unlinkSync(lease.receipt);
      leases.delete(lease.path);
      borrowed.push(lease);
    }
  }
  return (pid): void => {
    if (!storage || pid === undefined || !isProcessId(pid)) return;
    for (const lease of borrowed) {
      try {
        const alive = lease.owners
          .split("-")
          .filter((owner, index) => index === 0 || !ownerGone(Number(owner), index));
        record(
          storage,
          lease.path,
          [...new Set([...alive, String(pid)])].join("-"),
          lease.identity,
        );
      } catch {
        // The child has started. Missing evidence always prevents recovery.
        recordUnverifiedHandoff();
      }
    }
  };
}

export function forgetTempDirectory(path: string): void {
  const lease = lookup(path);
  if (!lease) return;
  leases.delete(lease.path);
  if (journal && lstatSync(lease.path, { throwIfNoEntry: false }) === undefined) {
    checkJournal(journal);
    unlinkSync(lease.receipt);
  }
}
