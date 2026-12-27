import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { rm } from "node:fs/promises";
import { connect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Switches an npm installation of Keiko to the version the in-app update installed beside it
 * (ADR-0099, npm updates).
 *
 * This file is copied next to the staged version and runs as its own process. It imports nothing
 * but Node's own modules, so no part of it lives in, or keeps a handle on, the folder it renames.
 *
 * Every step can be interrupted. What a later run finds on disk decides what it does, never a
 * remembered step number:
 *
 * | installed | previous | staged | meaning                          | next                       |
 * | --------- | -------- | ------ | -------------------------------- | -------------------------- |
 * | old       | -        | new    | nothing switched yet             | switch                     |
 * | -         | old      | new    | ended between the two renames    | finish the switch          |
 * | -         | old      | -      | ended while going back           | put the old version back   |
 * | old       | -        | -      | went back, not yet recorded      | record it, start the old   |
 * | old       | -        | new    | another Keiko still runs from it | wait, start the old one    |
 * | new       | old      | -      | switched, first start unproven   | start and prove it         |
 * | other     | any      | any    | somebody installed another build | drop the prepared update   |
 *
 * While the installation folder is moved, the `keiko` command points here, so the next `keiko …`
 * repairs an interrupted switch before it runs anything.
 */

export const UPDATE_WORK_FOLDER = ".keiko-update";
export const ACTIVATOR_FILE = "activate.mjs";
export const PENDING_FILE = "pending.json";
export const RESULT_FILE = "result.json";
export const PREVIOUS_FOLDER = "previous";
/** Set for every command the activator starts, so that command does not hand over again. */
export const ACTIVATION_ENV = "KEIKO_UPDATE_ACTIVATION";
/** The state directory of the start being handed over; the activator reads store versions there. */
export const ACTIVATION_STATE_DIR_ENV = "KEIKO_UPDATE_STATE_DIR";

/**
 * What the `keiko start` of the new version answers when it launched nothing for a reason that says
 * nothing about the version: another start is running, the port is taken. Part of the agreement
 * between two versions of Keiko, so it never changes.
 */
export const NOTHING_LAUNCHED_CODE = 75;
/**
 * What it answers when a Keiko process lives that it could not confirm, such as one that has not
 * answered yet. Part of the same agreement.
 */
export const LEFT_RUNNING_CODE = 76;
/** A wrong command line, which launches nothing either. */
const USAGE_CODE = 2;

export const ACTIVATION_LOCK_FILE = "activate.lock";
/** One small file per running Keiko of this installation, named by its process. */
export const RUNNING_FOLDER = "running";
const STORES_FILE = "stores.json";
/** Why an earlier run of this update ended in the middle; reported with the update's result. */
const INTERRUPTED_FILE = "interrupted.json";
const SHIM_FOLDER = "shims";
const FAILED_FOLDER = "failed";
const STAGE_ID = /^[a-z0-9]{1,16}$/u;
const SHIM_NAMES = ["keiko", "keiko.cmd", "keiko.ps1"] as const;
const PACKAGE_PATH = ["@oscharko-dev", "keiko"] as const;
const CLI_PATH = ["dist", "cli", "index.js"] as const;
const LOCK_POLL_MS = 250;
const LOCK_CONFIRM_MS = 100;
const LOCK_BEAT_MS = 2_000;
// Counted in polls, not read from a clock: a computer that slept lets the holder beat again first.
/** About 20 s without a sign of life: the process number in the lock belongs to somebody else. */
const LOCK_SILENT_POLLS = 80;
/** About 2 min. */
const LOCK_WAIT_POLLS = 480;
/** About 2 s. Windows refuses a file name for a moment after the file was removed. */
const LOCK_REFUSED_POLLS = 8;
const PORT_ANSWER_MS = 1_000;
// Protection software and the search indexer hold a file for moments, not minutes. About 20 s.
const RENAME_BACKOFF_MS = [0, 50, 100, 200, 400, 800, 1_600, 3_000, 5_000, 8_000] as const;
const RENAME_RETRY_CODES: ReadonlySet<string> = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);
const NOT_WRITABLE_CODES: ReadonlySet<string> = new Set(["EBUSY", "EPERM", "EACCES", "EROFS"]);

export type PackageActivationOutcome =
  "activated" | "not-activated" | "rolled-back" | "kept-after-failed-start";

export type PackageActivationReason =
  | "none"
  | "stage-missing"
  | "installation-changed"
  | "files-in-use"
  | "switch-failed"
  | "start-failed"
  | "stores-migrated"
  | "stop-failed";

export interface PendingPackageActivation {
  readonly schemaVersion: 1;
  readonly stageId: string;
  readonly sessionId: string;
  readonly correlationId: string;
  readonly fromVersion: string;
  readonly targetVersion: string;
}

/** The file system's own code behind a switch that failed; "other" for every code not named here. */
export const ACTIVATION_FAILURE_CODES = [
  "EBUSY",
  "EPERM",
  "EACCES",
  "ENOTEMPTY",
  "EEXIST",
  "ENOENT",
  "ENOSPC",
  "EROFS",
  "EXDEV",
  "EIO",
  "other",
] as const;

export type PackageActivationFailureCode = (typeof ACTIVATION_FAILURE_CODES)[number];

export interface PackageActivationResult {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  readonly correlationId: string;
  readonly fromVersion: string;
  readonly targetVersion: string;
  readonly outcome: PackageActivationOutcome;
  readonly reason: PackageActivationReason;
  readonly failureCode?: PackageActivationFailureCode | undefined;
  readonly durationMs: number;
}

export interface PackageLocations {
  readonly work: string;
  readonly installed: string;
  readonly previous: string;
  readonly failed: string;
  readonly binDir: string;
}

export interface ActivatorPorts {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly rename: (from: string, to: string) => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly isProcessAlive: (pid: number) => boolean;
  /** Whether something listens on this port of this computer. */
  readonly answersOn: (port: number) => Promise<boolean>;
  /** Runs the installed Keiko command; undefined when a signal ended it. */
  readonly runKeiko: (
    cli: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ) => Promise<number | undefined>;
  /** A value that changes whenever a store's schema changes; undefined when it has none. */
  readonly storeVersion: (path: string) => Promise<string | undefined>;
  readonly print: (line: string) => void;
}

/** Where everything lies, derived from the work folder inside the global `node_modules`. */
export function packageLocations(work: string, platform: NodeJS.Platform): PackageLocations {
  const nodeModules = dirname(work);
  const binDir =
    platform === "win32" ? dirname(nodeModules) : join(dirname(dirname(nodeModules)), "bin");
  return {
    work,
    installed: join(nodeModules, ...PACKAGE_PATH),
    previous: join(work, PREVIOUS_FOLDER),
    failed: join(work, FAILED_FOLDER),
    binDir,
  };
}

/** The staged installation npm wrote below its own prefix `<work>/<stageId>`. */
export function stagedPackageRoot(
  work: string,
  stageId: string,
  platform: NodeJS.Platform,
): string {
  const prefix = join(work, stageId);
  return platform === "win32"
    ? join(prefix, "node_modules", ...PACKAGE_PATH)
    : join(prefix, "lib", "node_modules", ...PACKAGE_PATH);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readRecord(path: string): Record<string, unknown> | undefined {
  try {
    return record(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    // Absent or incomplete: both mean "there is no such record", which every caller handles.
    return undefined;
  }
}

function text(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/u;
const IDENTIFIER = /^[\w.:-]{1,256}$/u;

export function readPendingActivation(work: string): PendingPackageActivation | undefined {
  const raw = readRecord(join(work, PENDING_FILE));
  if (raw?.schemaVersion !== 1) return undefined;
  const stageId = text(raw.stageId, STAGE_ID);
  const sessionId = text(raw.sessionId, IDENTIFIER);
  const correlationId = text(raw.correlationId, IDENTIFIER);
  const fromVersion = text(raw.fromVersion, VERSION);
  const targetVersion = text(raw.targetVersion, VERSION);
  if (stageId === undefined || sessionId === undefined || correlationId === undefined)
    return undefined;
  if (fromVersion === undefined || targetVersion === undefined) return undefined;
  return { schemaVersion: 1, stageId, sessionId, correlationId, fromVersion, targetVersion };
}

/** Writes a small file so that a later reader sees the old content or the new one, never half. */
export async function writeDurably(
  path: string,
  content: string,
  ports: RenamePorts,
): Promise<void> {
  const temporary = `${path}.tmp`;
  rmSync(temporary, { force: true });
  const handle = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(handle, content);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  await renamePatiently(temporary, path, ports);
}

/** The version of a package folder that can be started; undefined when it is absent or partial. */
export function installedVersion(root: string): string | undefined {
  if (!existsSync(join(root, ...CLI_PATH))) return undefined;
  return text(readRecord(join(root, "package.json"))?.version, VERSION);
}

function errorCode(error: unknown): string {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  return code ?? "";
}

function failureCodeOf(error: unknown): PackageActivationFailureCode {
  return ACTIVATION_FAILURE_CODES.find((code) => code === errorCode(error)) ?? "other";
}

export type RenamePorts = Pick<ActivatorPorts, "rename" | "sleep">;

async function renamePatiently(from: string, to: string, ports: RenamePorts): Promise<void> {
  const attempt = async (index: number): Promise<void> => {
    try {
      ports.rename(from, to);
    } catch (error) {
      const delay = RENAME_BACKOFF_MS[index + 1];
      if (delay === undefined || !RENAME_RETRY_CODES.has(errorCode(error))) throw error;
      await ports.sleep(delay);
      await attempt(index + 1);
    }
  };
  await attempt(0);
}

// ─── The `keiko` command while the installation folder is moved ─────────────────────────────────

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

interface Shim {
  readonly path: string;
  readonly backup: string;
  readonly link: boolean;
  /** The link's target or the script's text. */
  readonly content: string;
}

function readShim(name: string, at: PackageLocations): Shim | undefined {
  const path = join(at.binDir, name);
  const link = isLink(path);
  try {
    const content = link ? readlinkSync(path) : readFileSync(path, "utf8");
    return { path, backup: join(at.work, SHIM_FOLDER, name), link, content };
  } catch {
    // This platform has no such command file, or it is somebody else's and unreadable.
    return undefined;
  }
}

const INSTALLED_CLI_IN_SHIM = [
  "node_modules/@oscharko-dev/keiko/dist/cli/index.js",
  String.raw`node_modules\@oscharko-dev\keiko\dist\cli\index.js`,
] as const;

function activatorInShim(cli: string): string {
  const separator = cli.includes("\\") ? "\\" : "/";
  return ["node_modules", UPDATE_WORK_FOLDER, ACTIVATOR_FILE].join(separator);
}

function repointed(content: string): string {
  let next = content;
  for (const cli of INSTALLED_CLI_IN_SHIM) next = next.replaceAll(cli, activatorInShim(cli));
  return next;
}

function pointsHere(content: string): boolean {
  return content.replaceAll("\\", "/").includes(`${UPDATE_WORK_FOLDER}/${ACTIVATOR_FILE}`);
}

async function writeShim(shim: Shim, content: string, ports: ActivatorPorts): Promise<void> {
  const temporary = `${shim.path}.keiko-update`;
  rmSync(temporary, { force: true });
  if (shim.link) {
    symlinkSync(content, temporary);
  } else {
    writeFileSync(temporary, content);
    chmodSync(temporary, 0o755);
  }
  await renamePatiently(temporary, shim.path, ports);
}

async function repointShims(at: PackageLocations, ports: ActivatorPorts): Promise<void> {
  mkdirSync(join(at.work, SHIM_FOLDER), { recursive: true });
  for (const name of SHIM_NAMES) {
    const shim = readShim(name, at);
    // A command file that does not start this installation (a wrapper, another tool) is left alone.
    if (shim === undefined || repointed(shim.content) === shim.content) continue;
    await /* NOSONAR typescript:S9382 -- one shim after the other, each backed up before it is written */ writeDurably(
      shim.backup,
      shim.content,
      ports,
    );
    await /* NOSONAR typescript:S9382 -- one shim after the other */ writeShim(
      shim,
      repointed(shim.content),
      ports,
    );
  }
}

/** Whether a `keiko` command still points into the work folder, which must then stay. */
export function commandsPointHere(work: string, platform: NodeJS.Platform): boolean {
  const at = packageLocations(work, platform);
  return SHIM_NAMES.some((name) => pointsHere(readShim(name, at)?.content ?? ""));
}

async function restoreShims(at: PackageLocations, ports: ActivatorPorts): Promise<void> {
  for (const name of SHIM_NAMES) {
    const shim = readShim(name, at);
    // npm may have written its own command file since; only a file that points here is restored.
    if (shim === undefined || !pointsHere(shim.content) || !existsSync(shim.backup)) continue;
    try {
      await /* NOSONAR typescript:S9382 -- restore one shim after the other */ writeShim(
        shim,
        readFileSync(shim.backup, "utf8"),
        ports,
      );
    } catch {
      // The command still points here and still works: the next `keiko …` tries again.
      ports.print("The `keiko` command file is in use. Keiko restores it at the next command.");
    }
  }
}

// ─── One switch at a time ───────────────────────────────────────────────────────────────────────

export type LockPorts = Pick<ActivatorPorts, "isProcessAlive" | "sleep"> & {
  /** Called once when somebody else holds the lock for longer than a moment. */
  readonly waiting?: (() => void) | undefined;
  /** Whether the person gave up meanwhile. */
  readonly cancelled?: (() => boolean) | undefined;
};

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    // Gone, which the callers read as "nobody holds it".
    return undefined;
  }
}

function writeNew(path: string, content: string): boolean {
  try {
    writeFileSync(path, content, { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  }
}

/** Changes with every sign of life of the holder; undefined when there is no lock. */
function lockSign(path: string): string | undefined {
  const content = readText(path);
  if (content === undefined) return undefined;
  try {
    return `${content}@${String(statSync(path).mtimeMs)}`;
  } catch {
    return undefined;
  }
}

function holderEnded(sign: string, ports: LockPorts): boolean {
  const pid = Number(sign.slice(0, sign.indexOf(" ")));
  return Number.isSafeInteger(pid) && pid > 0 && !ports.isProcessAlive(pid);
}

/** Removes the abandoned lock that was seen, and puts back one somebody else took meanwhile. */
function removeAbandoned(path: string, seen: string): void {
  const aside = `${path}.${randomUUID().slice(0, 8)}`;
  try {
    renameSync(path, aside);
  } catch (error) {
    // Another start removed it first.
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  const taken = readText(aside);
  if (taken !== undefined && !seen.startsWith(`${taken}@`)) writeNew(path, taken);
  rmSync(aside, { force: true });
}

function heldBy(path: string, token: string): () => void {
  const beat = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(path, now, now);
    } catch {
      // The next beat tries again; a lock that is gone has nothing to keep alive.
    }
  }, LOCK_BEAT_MS);
  beat.unref();
  return () => {
    clearInterval(beat);
    try {
      if (readText(path) === token) rmSync(path, { force: true });
    } catch {
      // Without a sign of life it counts as abandoned, so the work it protected is not undone here.
    }
  };
}

interface LockWatch {
  seen: string | undefined;
  silent: number;
  refused: number;
}

/** Whether the file system refused the lock file only for the moment. */
function mayRetryRefusal(error: unknown, watch: LockWatch): boolean {
  watch.refused += 1;
  return NOT_WRITABLE_CODES.has(errorCode(error)) && watch.refused < LOCK_REFUSED_POLLS;
}

/** One try. False when somebody else holds the lock, or gave it up just now and it may be free. */
async function tryLock(
  path: string,
  token: string,
  ports: LockPorts,
  watch: LockWatch,
): Promise<boolean> {
  if (writeNew(path, token)) {
    // Whoever removed an abandoned lock in this very moment may have moved this one aside.
    await ports.sleep(LOCK_CONFIRM_MS);
    if (readText(path) === token) return true;
  }
  const sign = lockSign(path);
  watch.silent = sign === watch.seen ? watch.silent + 1 : 0;
  watch.seen = sign;
  if (sign !== undefined && (holderEnded(sign, ports) || watch.silent >= LOCK_SILENT_POLLS))
    removeAbandoned(path, sign);
  else await ports.sleep(LOCK_POLL_MS);
  watch.refused = 0;
  return false;
}

/**
 * Takes a lock file and returns how to give it back; undefined when somebody else keeps it. The
 * holder touches the file while it works, so a lock left by a power loss is recognised even when
 * its process number was given to another program since. Throws the file system's own error where
 * this account may not write.
 */
export async function takeLock(
  path: string,
  ports: LockPorts,
  waitPolls: number = LOCK_WAIT_POLLS,
): Promise<(() => void) | undefined> {
  const token = `${String(process.pid)} ${randomUUID()}`;
  const watch: LockWatch = { seen: undefined, silent: 0, refused: 0 };
  for (let poll = 0; poll <= waitPolls && ports.cancelled?.() !== true; poll += 1) {
    if (poll === LOCK_REFUSED_POLLS) ports.waiting?.();
    try {
      if (await tryLock(path, token, ports, watch)) return heldBy(path, token);
    } catch (error) {
      if (!mayRetryRefusal(error, watch)) throw error;
      await /* NOSONAR typescript:S9382 -- a poll */ ports.sleep(LOCK_POLL_MS);
    }
  }
  return undefined;
}

// ─── Other running Keikos of this installation ──────────────────────────────────────────────────

/** The ports of every Keiko that runs from this installation, whatever its state directory is. */
export async function runningPorts(
  work: string,
  ports: Pick<ActivatorPorts, "isProcessAlive" | "answersOn">,
  exceptPid?: number,
): Promise<readonly number[]> {
  const folder = join(work, RUNNING_FOLDER);
  const names = existsSync(folder) ? readdirSync(folder) : [];
  const found: number[] = [];
  for (const name of names) {
    const entry = readRecord(join(folder, name));
    const { pid, port } = entry ?? {};
    if (typeof pid !== "number" || typeof port !== "number" || pid === exceptPid) continue;
    // Both: after a crash the number may belong to another process, which does not listen there.
    if (
      ports.isProcessAlive(pid) &&
      (await /* NOSONAR typescript:S9382 -- one port after the other */ ports.answersOn(port))
    )
      found.push(port);
  }
  return found;
}

// ─── Moving the folders ─────────────────────────────────────────────────────────────────────────

type SwitchState =
  | { readonly kind: "switched" }
  | { readonly kind: "untouched" }
  | { readonly kind: "waiting"; readonly ports: readonly number[] }
  | { readonly kind: "went-back" }
  | {
      readonly kind: "ended";
      readonly reason: PackageActivationReason;
      readonly failureCode?: PackageActivationFailureCode;
    };

function failedMove(error: unknown): {
  readonly reason: "files-in-use" | "switch-failed";
  readonly failureCode: PackageActivationFailureCode;
} {
  const failureCode = failureCodeOf(error);
  const inUse = RENAME_RETRY_CODES.has(failureCode);
  return { reason: inUse ? "files-in-use" : "switch-failed", failureCode };
}

interface Activation {
  readonly at: PackageLocations;
  readonly pending: PendingPackageActivation;
  readonly staged: string;
  readonly ports: ActivatorPorts;
  readonly startedAt: number;
}

/** Whether nothing is installed: no folder, or an empty one, which is removed. */
function isMissing(folder: string): boolean {
  try {
    // A link (`npm link`) is somebody's installation; Windows would remove it like an empty folder.
    if (!lstatSync(folder).isDirectory() || readdirSync(folder).length > 0) return false;
  } catch (error) {
    return errorCode(error) === "ENOENT";
  }
  try {
    rmdirSync(folder);
  } catch {
    // Still held by a program: whoever moves a version here tries to remove it again.
  }
  return true;
}

async function moveInto(activation: Activation, from: string): Promise<void> {
  const { at, ports } = activation;
  mkdirSync(dirname(at.installed), { recursive: true });
  await renamePatiently(from, at.installed, {
    sleep: ports.sleep,
    rename: (source, target): void => {
      // Windows moves nothing onto an existing folder, not even onto an empty one.
      isMissing(target);
      ports.rename(source, target);
    },
  });
}

/** The installation folder is missing: whichever complete version exists goes there. */
async function repairMissing(activation: Activation): Promise<SwitchState> {
  const { at, pending, staged } = activation;
  if (installedVersion(staged) === pending.targetVersion) {
    await moveInto(activation, staged);
    return { kind: "switched" };
  }
  if (installedVersion(at.previous) === undefined)
    return { kind: "ended", reason: "stage-missing" };
  await moveInto(activation, at.previous);
  return withoutStage(activation);
}

/** The old version is in place. The new one lies beside it when it was started and moved away. */
function withoutStage({ at, pending }: Activation): SwitchState {
  return installedVersion(at.failed) === pending.targetVersion
    ? { kind: "went-back" }
    : { kind: "ended", reason: "stage-missing" };
}

/** A folder or a file; Windows may hold either for a moment. */
function removePath(path: string): Promise<void> {
  return rm(path, { recursive: true, force: true, maxRetries: 5 });
}

async function switchFolders(activation: Activation): Promise<SwitchState> {
  const { at, ports, staged } = activation;
  try {
    await removePath(at.previous);
    await repointShims(at, ports);
    await renamePatiently(at.installed, at.previous, ports);
  } catch (error) {
    // The installed folder was not moved, so the old version stays.
    return { kind: "ended", ...failedMove(error) };
  }
  try {
    await moveInto(activation, staged);
    return { kind: "switched" };
  } catch (error) {
    await moveInto(activation, at.previous);
    return { kind: "ended", ...failedMove(error) };
  }
}

async function switchWhenAlone(activation: Activation): Promise<SwitchState> {
  const others = await runningPorts(activation.at.work, activation.ports);
  return others.length === 0 ? switchFolders(activation) : { kind: "waiting", ports: others };
}

async function settleFolders(activation: Activation, mayStart: boolean): Promise<SwitchState> {
  const { at, pending, staged } = activation;
  if (isMissing(at.installed)) return repairMissing(activation);
  const installed = installedVersion(at.installed);
  if (installed === pending.targetVersion) {
    // Without the version this update moved aside, it did not put the new one there: a person
    // installed it, so there is nothing to prove and nothing to go back to.
    return installedVersion(at.previous) === pending.fromVersion
      ? { kind: "switched" }
      : { kind: "ended", reason: "none" };
  }
  if (installed !== pending.fromVersion) return { kind: "ended", reason: "installation-changed" };
  if (installedVersion(staged) !== pending.targetVersion) return withoutStage(activation);
  return mayStart ? switchWhenAlone(activation) : { kind: "untouched" };
}

// ─── Proving the new version ────────────────────────────────────────────────────────────────────

const STORE_FOLDER_DEPTH = 4;
/** Below the state directory, but never a store: logs, evidence and checked-out repositories. */
const NOT_STORES: ReadonlySet<string> = new Set([
  "logs",
  "evidence",
  "browser-handoff",
  "task-workspaces",
]);

function databasesBelow(folder: string, depth: number): readonly string[] {
  let entries: readonly Dirent[];
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    // This folder does not exist yet: a store the start creates there is no migration.
    return [];
  }
  return entries.flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isFile()) return entry.name.endsWith(".db") ? [path] : [];
    const enter = entry.isDirectory() && depth > 0 && !NOT_STORES.has(entry.name);
    return enter ? databasesBelow(path, depth - 1) : [];
  });
}

/**
 * The stores a start may migrate. An older Keiko refuses a store a newer one migrated, so going
 * back is only safe while none of these changed its schema. They are looked for, not listed: a list
 * of names would silently miss a store that moved or was added later.
 */
export function storeFiles(stateDir: string, env: NodeJS.ProcessEnv): readonly string[] {
  const files = [stateDir, env.KEIKO_UI_DATA_DIR, env.KEIKO_MEMORY_DIR].flatMap((folder) =>
    folder === undefined || folder === ""
      ? []
      : databasesBelow(resolve(folder), STORE_FOLDER_DEPTH),
  );
  return [...new Set(files)];
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

function named(value: string | undefined): string | undefined {
  return value === "" ? undefined : value;
}

function stateDirOf(args: readonly string[], env: NodeJS.ProcessEnv): string {
  return resolve(
    named(env[ACTIVATION_STATE_DIR_ENV]) ??
      named(flagValue(args, "--state-dir")) ??
      named(env.KEIKO_STATE_DIR) ??
      ".keiko",
  );
}

/** One entry per store that exists before the start; a store created by the start is no migration. */
async function storeVersions(
  files: readonly string[],
  ports: ActivatorPorts,
): Promise<ReadonlyMap<string, string>> {
  const versions = new Map<string, string>();
  for (const file of files) {
    if (!existsSync(file)) continue;
    versions.set(
      file,
      (await /* NOSONAR typescript:S9382 -- one store after the other */ ports.storeVersion(
        file,
      )) ?? "unreadable",
    );
  }
  return versions;
}

function recordedStores(work: string, stageId: string): ReadonlyMap<string, string> {
  const recorded = readRecord(join(work, STORES_FILE));
  const versions = recorded?.stageId === stageId ? record(recorded.versions) : undefined;
  return new Map(
    Object.entries(versions ?? {}).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

/**
 * The stores' versions before the new Keiko started for the first time. They are kept on disk: a
 * first start that was interrupted may already have migrated a store, and a later one that fails
 * must still see that.
 */
async function storesBeforeFirstStart(
  activation: Activation,
  args: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const { at, pending, ports } = activation;
  const files = storeFiles(stateDirOf(args, ports.env), ports.env);
  const before = new Map([
    ...(await storeVersions(files, ports)),
    ...recordedStores(at.work, pending.stageId),
  ]);
  const content = { stageId: pending.stageId, versions: Object.fromEntries(before) };
  await writeDurably(join(at.work, STORES_FILE), `${JSON.stringify(content)}\n`, ports);
  return before;
}

async function storesMigrated(
  before: ReadonlyMap<string, string>,
  ports: ActivatorPorts,
): Promise<boolean> {
  const after = await storeVersions([...before.keys()], ports);
  return [...before].some(([file, version]) => after.has(file) && after.get(file) !== version);
}

function childEnvironment(ports: ActivatorPorts): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...ports.env, [ACTIVATION_ENV]: "1" };
  Reflect.deleteProperty(env, ACTIVATION_STATE_DIR_ENV);
  return env;
}

function runInstalled(
  activation: Pick<Activation, "at" | "ports">,
  args: readonly string[],
): Promise<number | undefined> {
  const cli = join(activation.at.installed, ...CLI_PATH);
  return activation.ports.runKeiko(cli, args, childEnvironment(activation.ports));
}

/** Why an earlier run of the same update ended in the middle. */
function interruptedBy(work: string, stageId: string): PackageActivationFailureCode | undefined {
  const noted = readRecord(join(work, INTERRUPTED_FILE));
  if (noted?.stageId !== stageId) return undefined;
  return ACTIVATION_FAILURE_CODES.find((code) => code === noted.failureCode);
}

/** The run that ends here has no log of its own; the next result carries the cause into it. */
async function noteInterruption(
  work: string,
  ports: ActivatorPorts,
  error: unknown,
): Promise<void> {
  const stageId = readPendingActivation(work)?.stageId;
  if (stageId === undefined) return;
  const note = JSON.stringify({ stageId, failureCode: failureCodeOf(error) });
  try {
    await writeDurably(join(work, INTERRUPTED_FILE), `${note}\n`, ports);
  } catch {
    // The same disk refused the update's own step: that error is the one to show.
  }
}

async function writeResult(
  activation: Activation,
  outcome: PackageActivationOutcome,
  reason: PackageActivationReason,
  code?: PackageActivationFailureCode,
): Promise<void> {
  const { at, pending, ports } = activation;
  const failureCode = code ?? interruptedBy(at.work, pending.stageId);
  const result: PackageActivationResult = {
    schemaVersion: 1,
    sessionId: pending.sessionId,
    correlationId: pending.correlationId,
    fromVersion: pending.fromVersion,
    targetVersion: pending.targetVersion,
    outcome,
    reason,
    ...(failureCode === undefined ? {} : { failureCode }),
    durationMs: Math.max(0, Math.round(ports.now() - activation.startedAt)),
  };
  await writeDurably(join(at.work, RESULT_FILE), `${JSON.stringify(result)}\n`, ports);
}

async function forgetPending({ at, ports }: Activation): Promise<void> {
  // The pending record first: with it but without the stores' versions, a later failed start would
  // go back over converted data.
  await removePath(join(at.work, PENDING_FILE));
  // The others name their stage, so what is left of them says nothing and must not stop Keiko.
  for (const name of [STORES_FILE, INTERRUPTED_FILE]) {
    try {
      await /* NOSONAR typescript:S9382 -- one removal after the other, a failure is noted per folder */ removePath(
        join(at.work, name),
      );
    } catch {
      ports.print("Some files of the update are still in use. Keiko leaves them there.");
    }
  }
}

async function finish(
  activation: Activation,
  outcome: PackageActivationOutcome,
  reason: PackageActivationReason,
  failureCode?: PackageActivationFailureCode,
): Promise<void> {
  await writeResult(activation, outcome, reason, failureCode);
  await forgetPending(activation);
}

/** Frees the disk space of whatever is no longer needed; what is still held open is left behind. */
async function removeLeftovers(activation: Activation): Promise<void> {
  const { at, pending } = activation;
  // The only version that can start is never removed.
  const previous = installedVersion(at.installed) === undefined ? [] : [at.previous];
  for (const folder of [...previous, at.failed, join(at.work, pending.stageId)]) {
    try {
      await /* NOSONAR typescript:S9382 -- one removal after the other, a failure is noted per folder */ removePath(
        folder,
      );
    } catch {
      activation.ports.print(
        "Some files of the update are still in use. Keiko removes them later.",
      );
    }
  }
}

/** Why the new version stays although it did not start. */
interface KeptReason {
  readonly reason: "stores-migrated" | "stop-failed" | "switch-failed" | "files-in-use";
  readonly failureCode?: PackageActivationFailureCode;
}

/** The new version may not even load; the previous one stops the same recorded process. */
async function stopNewVersion(
  { at, ports }: Activation,
  stopArgs: readonly string[],
): Promise<boolean> {
  for (const root of [at.installed, at.previous]) {
    const cli = join(root, ...CLI_PATH);
    if ((await ports.runKeiko(cli, ["stop", ...stopArgs], childEnvironment(ports))) === 0)
      return true;
  }
  return false;
}

/** Undefined once the old version is back in place. */
async function goBack(
  activation: Activation,
  stopArgs: readonly string[],
  before: ReadonlyMap<string, string>,
): Promise<KeptReason | undefined> {
  const { at, ports } = activation;
  const stopped = await stopNewVersion(activation, stopArgs);
  // Compared after the stop: until then the new version could still convert a store.
  if (await storesMigrated(before, ports)) return { reason: "stores-migrated" };
  // A Keiko started meanwhile still runs from this folder: it is not moved under it.
  if (!stopped || (await runningPorts(at.work, ports)).length > 0) return { reason: "stop-failed" };
  try {
    await removePath(at.failed);
    await repointShims(at, ports);
    await renamePatiently(at.installed, at.failed, ports);
  } catch (error) {
    await restoreShims(at, ports);
    return failedMove(error);
  }
  await moveInto(activation, at.previous);
  await restoreShims(at, ports);
  return undefined;
}

const KEPT_BECAUSE: Readonly<Record<KeptReason["reason"], string>> = {
  "stores-migrated":
    "Your data may already be converted for this version, so Keiko stays on it. Run `keiko start` again.",
  "stop-failed": "It could not be stopped. Run `keiko stop`, then `keiko start`.",
  "switch-failed":
    "The previous version could not be put back, so Keiko stays on this one. Run `keiko start` again.",
  "files-in-use":
    "Another program is using its files, so the previous version could not be put back. Run `keiko start` again.",
};

async function keepAfterFailedStart(
  activation: Activation,
  { reason, failureCode }: KeptReason,
): Promise<void> {
  // Only converted data rules the way back out. Otherwise the next start tries both again.
  if (reason === "stores-migrated") await finish(activation, "kept-after-failed-start", reason);
  else await writeResult(activation, "kept-after-failed-start", reason, failureCode);
  activation.ports.print(
    `Keiko ${activation.pending.targetVersion} did not start. ${KEPT_BECAUSE[reason]}`,
  );
}

function stateDirArgs(args: readonly string[], env: NodeJS.ProcessEnv): readonly string[] {
  return ["--state-dir", stateDirOf(args, env)];
}

/** The new version started; the previous one is no longer needed. */
async function keepNewVersion(activation: Activation): Promise<void> {
  const { ports, pending } = activation;
  await forgetPending(activation);
  await removeLeftovers(activation);
  ports.print(`Keiko was updated from ${pending.fromVersion} to ${pending.targetVersion}.`);
}

async function wentBack(activation: Activation): Promise<void> {
  const { ports, pending } = activation;
  await finish(activation, "rolled-back", "start-failed");
  await removeLeftovers(activation);
  ports.print(
    `Keiko ${pending.targetVersion} did not start. Keiko went back to ${pending.fromVersion}; nothing was lost.`,
  );
}

/** The exit code the person's shell sees; the two codes above are meant for this process only. */
function ownCode(code: number | undefined): number {
  if (code === NOTHING_LAUNCHED_CODE || code === LEFT_RUNNING_CODE) return 1;
  return code ?? 130;
}

/**
 * A command line the old version read and handed over is one the new version has to read too: there
 * a usage error speaks against the version, and in a command a person just typed it does not.
 */
function launchedNothing(code: number, env: NodeJS.ProcessEnv): boolean {
  const handedOver = named(env[ACTIVATION_STATE_DIR_ENV]) !== undefined;
  return code === NOTHING_LAUNCHED_CODE || (code === USAGE_CODE && !handedOver);
}

/** Nothing was launched, and not because of the version: the next start proves it. */
async function leaveUnproven({ at, pending, ports }: Activation): Promise<void> {
  await removePath(join(at.work, RESULT_FILE));
  ports.print(
    `Keiko ${pending.targetVersion} is in place but was not started. Run \`keiko start\` again to finish the update.`,
  );
}

async function startAndProve(activation: Activation, args: readonly string[]): Promise<number> {
  const { at, ports } = activation;
  const before = await storesBeforeFirstStart(activation, args);
  // The started Keiko reads it and closes the update; a failed start replaces it below.
  await writeResult(activation, "activated", "none");
  if ((await runningPorts(at.work, ports)).length > 0) {
    // An interrupted first start left the new version running: it has proven that it starts, and
    // its folder must not be moved. This start says nothing about the version any more.
    await keepNewVersion(activation);
    return ownCode(await runInstalled(activation, args));
  }
  const code = await runInstalled(activation, args);
  // A person's Ctrl-C or a signal says nothing about the version: the next start proves it.
  if (code === undefined) return 130;
  if (code === 0) {
    await keepNewVersion(activation);
    return 0;
  }
  if (launchedNothing(code, ports.env)) {
    await leaveUnproven(activation);
    return ownCode(code);
  }
  if (code === LEFT_RUNNING_CODE) {
    // A process still lives, or the start could not tell what it is: nothing is stopped or moved,
    // and the update stays open for a later start to prove.
    ports.print(
      `Keiko ${activation.pending.targetVersion} is not confirmed yet, so nothing was taken back. Run \`keiko start\` again in a few minutes.`,
    );
    return ownCode(code);
  }
  return settleFailedStart(activation, args, before, code);
}

async function settleFailedStart(
  activation: Activation,
  args: readonly string[],
  before: ReadonlyMap<string, string>,
  code: number,
): Promise<number> {
  const { ports } = activation;
  const kept = await goBack(activation, stateDirArgs(args, ports.env), before);
  if (kept !== undefined) {
    await keepAfterFailedStart(activation, kept);
    return code;
  }
  await wentBack(activation);
  return ownCode(await runInstalled(activation, args));
}

/** A command that launches Keiko; asking for its help launches nothing. */
function isStart(args: readonly string[]): boolean {
  if (args.includes("--help") || args.includes("-h")) return false;
  return args[0] === "start" || args[0] === "restart";
}

function notSwitchedMessage(
  { fromVersion, targetVersion }: PendingPackageActivation,
  reason: PackageActivationReason,
): string {
  if (reason === "files-in-use")
    return `Keiko could not switch to ${targetVersion} because another program is using its files. Version ${fromVersion} stays in use.`;
  if (reason === "switch-failed")
    return `Keiko could not switch to ${targetVersion}. Version ${fromVersion} stays in use.`;
  return `The prepared update to ${targetVersion} was dropped. The installed version stays in use.`;
}

async function endWithoutSwitch(
  activation: Activation,
  { reason, failureCode }: Extract<SwitchState, { kind: "ended" }>,
): Promise<void> {
  const { ports, pending } = activation;
  if (reason === "none") {
    await finish(activation, "activated", reason);
  } else {
    await finish(activation, "not-activated", reason, failureCode);
    ports.print(notSwitchedMessage(pending, reason));
  }
  await removeLeftovers(activation);
}

function waitingMessage(
  { fromVersion, targetVersion }: PendingPackageActivation,
  ports: readonly number[],
): string {
  return `Keiko ${targetVersion} is prepared, but another Keiko of this installation is still running (port ${ports.join(", ")}). Stop it and start Keiko again to switch. ${fromVersion} starts for now.`;
}

async function reportState(activation: Activation, state: SwitchState): Promise<void> {
  if (state.kind === "ended") await endWithoutSwitch(activation, state);
  if (state.kind === "went-back") await wentBack(activation);
  if (state.kind === "waiting")
    activation.ports.print(waitingMessage(activation.pending, state.ports));
}

/** Settles the folders; the exit code when this run also started the new version, else undefined. */
async function settle(
  activation: Activation,
  args: readonly string[],
): Promise<number | undefined> {
  const state = await settleFolders(activation, isStart(args));
  await restoreShims(activation.at, activation.ports);
  await reportState(activation, state);
  return state.kind === "switched" && isStart(args) ? startAndProve(activation, args) : undefined;
}

async function settleLocked(
  at: PackageLocations,
  args: readonly string[],
  ports: ActivatorPorts,
): Promise<number | undefined> {
  const pending = readPendingActivation(at.work);
  if (pending === undefined) {
    await restoreShims(at, ports);
    return undefined;
  }
  const staged = stagedPackageRoot(at.work, pending.stageId, ports.platform);
  return settle({ at, pending, staged, ports, startedAt: ports.now() }, args);
}

/** Runs without the lock: the command may live as long as the person wants it to. */
async function runUnswitched(
  at: PackageLocations,
  args: readonly string[],
  ports: ActivatorPorts,
): Promise<number> {
  // A start is marked, so it does not come back here for an update that still waits.
  const env = isStart(args) ? childEnvironment(ports) : ports.env;
  return ownCode(await ports.runKeiko(join(at.installed, ...CLI_PATH), args, env));
}

/** This account may not change the installation: the version that is there starts all the same. */
function runWithoutWriting(
  at: PackageLocations,
  args: readonly string[],
  ports: ActivatorPorts,
  error: unknown,
): Promise<number> {
  const version = installedVersion(at.installed);
  if (version === undefined || !NOT_WRITABLE_CODES.has(errorCode(error))) throw error;
  const target = readPendingActivation(at.work)?.targetVersion;
  if (target !== undefined && target !== version)
    ports.print(
      `Keiko ${target} is prepared, but this account may not write to the installation folder. Version ${version} is used for now.`,
    );
  return runUnswitched(at, args, ports);
}

/**
 * Settles a prepared update and then runs `keiko <args>` on whatever version is installed. Returns
 * that command's exit code.
 */
export async function runPackageActivation(
  work: string,
  args: readonly string[],
  ports: ActivatorPorts,
): Promise<number> {
  const at = packageLocations(work, ports.platform);
  let release: (() => void) | undefined;
  try {
    release = await takeLock(join(work, ACTIVATION_LOCK_FILE), {
      ...ports,
      waiting: (): void => {
        ports.print("Another Keiko start is finishing an update. Waiting for it.");
      },
    });
  } catch (error) {
    return runWithoutWriting(at, args, ports, error);
  }
  if (release === undefined) {
    ports.print("Another Keiko start is finishing an update. Try again in a moment.");
    return 1;
  }
  let code: number | undefined;
  try {
    code = await settleLocked(at, args, ports);
  } catch (error) {
    await noteInterruption(work, ports, error);
    throw error;
  } finally {
    release();
  }
  return code ?? runUnswitched(at, args, ports);
}

// ─── Production ports ───────────────────────────────────────────────────────────────────────────

/** Ctrl-C and an ended session: 128 + signal where the command handled it, and Windows' own code. */
const INTERRUPTED_CODES: ReadonlySet<number> = new Set([129, 130, 143, 0xc000013a]);

/** The signals a crashing program ends with: they speak against the version, not for a person. */
const CRASH_SIGNALS: ReadonlySet<NodeJS.Signals> = new Set([
  "SIGABRT",
  "SIGBUS",
  "SIGFPE",
  "SIGILL",
  "SIGSEGV",
  "SIGTRAP",
]);

/** The exit code that says something about the version; undefined when somebody ended the command. */
export function startCode(code: number | null, signal: NodeJS.Signals | null): number | undefined {
  if (signal !== null) return CRASH_SIGNALS.has(signal) ? 1 : undefined;
  return INTERRUPTED_CODES.has(code ?? 0) ? undefined : (code ?? 1);
}

function runKeikoProcess(
  cli: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<number | undefined> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env,
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", () => {
      resolveRun(1);
    });
    child.once("exit", (code, signal) => {
      resolveRun(startCode(code, signal));
    });
  });
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

function answersOnLoopback(port: number): Promise<boolean> {
  return new Promise((resolveAnswer) => {
    const socket = connect({ host: "127.0.0.1", port, timeout: PORT_ANSWER_MS });
    const settle = (answers: boolean): void => {
      socket.destroy();
      resolveAnswer(answers);
    };
    socket.once("connect", () => {
      settle(true);
    });
    socket.once("error", () => {
      settle(false);
    });
    // A busy Keiko accepts late: a port that neither refuses nor answers counts as in use.
    socket.once("timeout", () => {
      settle(true);
    });
  });
}

/** SQLite's own schema counter plus the store's version number; both survive an unclean end. */
async function sqliteStoreVersion(path: string): Promise<string | undefined> {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      const schema = record(database.prepare("PRAGMA schema_version").get())?.schema_version;
      const user = record(database.prepare("PRAGMA user_version").get())?.user_version;
      return `${String(schema)}:${String(user)}`;
    } finally {
      database.close();
    }
  } catch {
    return undefined;
  }
}

export function productionActivatorPorts(): ActivatorPorts {
  return {
    platform: process.platform,
    env: process.env,
    rename: renameSync,
    sleep: (ms): Promise<void> =>
      new Promise((resolveSleep) => {
        setTimeout(resolveSleep, ms);
      }),
    now: Date.now,
    isProcessAlive: processAlive,
    answersOn: answersOnLoopback,
    runKeiko: runKeikoProcess,
    storeVersion: sqliteStoreVersion,
    print: (line): void => {
      process.stdout.write(`${line}\n`);
    },
  };
}

// Only the copy beside the staged version runs; an import of this module starts nothing.
const self = fileURLToPath(import.meta.url);
if (self.endsWith(ACTIVATOR_FILE)) {
  process.on("SIGINT", () => {
    // The started command receives the same Ctrl-C and ends; the switch itself is finished first.
  });
  try {
    process.exitCode = await runPackageActivation(
      dirname(self),
      process.argv.slice(2),
      productionActivatorPorts(),
    );
  } catch (error) {
    // The code only: a file system message carries the person's paths.
    process.stderr.write(
      `Keiko could not finish the update (${errorCode(error) || "unexpected"}). Run \`keiko start\` again.\n`,
    );
    process.exitCode = 1;
  }
}
