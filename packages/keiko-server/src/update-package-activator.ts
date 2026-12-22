import { spawn } from "node:child_process";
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
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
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

const LOCK_FILE = "activate.lock";
const SHIM_FOLDER = "shims";
const FAILED_FOLDER = "failed";
const STAGE_ID = /^[a-z0-9]{1,16}$/u;
const SHIM_NAMES = ["keiko", "keiko.cmd", "keiko.ps1"] as const;
const PACKAGE_PATH = ["@oscharko-dev", "keiko"] as const;
const CLI_PATH = ["dist", "cli", "index.js"] as const;
const LOCK_POLL_MS = 250;
const LOCK_WAIT_MS = 120_000;
const LOCK_UNREADABLE_GRACE_MS = 5_000;
// Protection software and the search indexer hold a file for moments, not minutes. About 20 s.
const RENAME_BACKOFF_MS = [0, 50, 100, 200, 400, 800, 1_600, 3_000, 5_000, 8_000] as const;
const RENAME_RETRY_CODES: ReadonlySet<string> = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);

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
export function writeDurably(
  path: string,
  content: string | Buffer,
  rename: ActivatorPorts["rename"] = renameSync,
): void {
  const temporary = `${path}.tmp`;
  rmSync(temporary, { force: true });
  const handle = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(handle, content);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  rename(temporary, path);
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

async function renamePatiently(from: string, to: string, ports: ActivatorPorts): Promise<void> {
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

function writeShim(shim: Shim, content: string, rename: ActivatorPorts["rename"]): void {
  const temporary = `${shim.path}.keiko-update`;
  rmSync(temporary, { force: true });
  if (shim.link) {
    symlinkSync(content, temporary);
  } else {
    writeFileSync(temporary, content);
    chmodSync(temporary, 0o755);
  }
  rename(temporary, shim.path);
}

function repointShims(at: PackageLocations, ports: ActivatorPorts): void {
  mkdirSync(join(at.work, SHIM_FOLDER), { recursive: true });
  for (const name of SHIM_NAMES) {
    const shim = readShim(name, at);
    // A command file that does not start this installation (a wrapper, another tool) is left alone.
    if (shim === undefined || repointed(shim.content) === shim.content) continue;
    writeDurably(shim.backup, shim.content, ports.rename);
    writeShim(shim, repointed(shim.content), ports.rename);
  }
}

function restoreShims(at: PackageLocations, ports: ActivatorPorts): void {
  for (const name of SHIM_NAMES) {
    const shim = readShim(name, at);
    // npm may have written its own command file since; only a file that points here is restored.
    if (shim === undefined || !pointsHere(shim.content) || !existsSync(shim.backup)) continue;
    writeShim(shim, readFileSync(shim.backup, "utf8"), ports.rename);
  }
}

// ─── One switch at a time ───────────────────────────────────────────────────────────────────────

function lockHolder(path: string, ports: ActivatorPorts): "live" | "gone" {
  try {
    const pid = Number(readFileSync(path, "utf8"));
    if (Number.isSafeInteger(pid) && pid > 0) return ports.isProcessAlive(pid) ? "live" : "gone";
    // Created but not yet written, or cut off by a power loss.
    return ports.now() - statSync(path).mtimeMs > LOCK_UNREADABLE_GRACE_MS ? "gone" : "live";
  } catch {
    return "gone";
  }
}

function tryLock(path: string): boolean {
  try {
    writeFileSync(path, String(process.pid), { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  }
}

async function acquireLock(work: string, ports: ActivatorPorts): Promise<boolean> {
  const path = join(work, LOCK_FILE);
  const deadline = ports.now() + LOCK_WAIT_MS;
  const attempt = async (): Promise<boolean> => {
    if (tryLock(path)) return true;
    if (lockHolder(path, ports) === "gone") rmSync(path, { force: true });
    else if (ports.now() >= deadline) return false;
    else await ports.sleep(LOCK_POLL_MS);
    return attempt();
  };
  return attempt();
}

function releaseLock(work: string): void {
  rmSync(join(work, LOCK_FILE), { force: true });
}

// ─── Moving the folders ─────────────────────────────────────────────────────────────────────────

type SwitchState =
  | { readonly kind: "switched" }
  | { readonly kind: "untouched" }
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

async function moveInto(activation: Activation, from: string): Promise<void> {
  mkdirSync(dirname(activation.at.installed), { recursive: true });
  await renamePatiently(from, activation.at.installed, activation.ports);
}

/** The installation folder is missing: whichever complete version exists goes there. */
async function repairMissing(activation: Activation): Promise<SwitchState> {
  const { at, pending, staged } = activation;
  if (installedVersion(staged) === pending.targetVersion) {
    await moveInto(activation, staged);
    return { kind: "switched" };
  }
  if (installedVersion(at.previous) !== undefined) await moveInto(activation, at.previous);
  return { kind: "ended", reason: "stage-missing" };
}

async function switchFolders(activation: Activation): Promise<SwitchState> {
  const { at, ports, staged } = activation;
  try {
    rmSync(at.previous, { recursive: true, force: true, maxRetries: 3 });
    repointShims(at, ports);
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

async function settleFolders(activation: Activation, mayStart: boolean): Promise<SwitchState> {
  const { at, pending, staged } = activation;
  const installed = installedVersion(at.installed);
  if (installed === undefined) return repairMissing(activation);
  if (installed === pending.targetVersion) {
    // Without the previous folder this version was not put there by this update: a person installed
    // it, so there is nothing to prove and nothing to go back to.
    return installedVersion(at.previous) === undefined
      ? { kind: "ended", reason: "none" }
      : { kind: "switched" };
  }
  if (installed !== pending.fromVersion) return { kind: "ended", reason: "installation-changed" };
  if (installedVersion(staged) !== pending.targetVersion)
    return { kind: "ended", reason: "stage-missing" };
  return mayStart ? switchFolders(activation) : { kind: "untouched" };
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

function stateDirOf(args: readonly string[], env: NodeJS.ProcessEnv): string {
  return resolve(
    env[ACTIVATION_STATE_DIR_ENV] ??
      flagValue(args, "--state-dir") ??
      env.KEIKO_STATE_DIR ??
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
    versions.set(file, (await ports.storeVersion(file)) ?? "unreadable");
  }
  return versions;
}

async function storesMigrated(
  before: ReadonlyMap<string, string>,
  ports: ActivatorPorts,
): Promise<boolean> {
  const after = await storeVersions([...before.keys()], ports);
  return [...before].some(([file, version]) => after.get(file) !== version);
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

function writeResult(
  activation: Activation,
  outcome: PackageActivationOutcome,
  reason: PackageActivationReason,
  failureCode?: PackageActivationFailureCode,
): void {
  const { at, pending, ports } = activation;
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
  writeDurably(join(at.work, RESULT_FILE), `${JSON.stringify(result)}\n`, ports.rename);
}

function forgetPending(activation: Activation): void {
  rmSync(join(activation.at.work, PENDING_FILE), { force: true });
}

function finish(
  activation: Activation,
  outcome: PackageActivationOutcome,
  reason: PackageActivationReason,
  failureCode?: PackageActivationFailureCode,
): void {
  writeResult(activation, outcome, reason, failureCode);
  forgetPending(activation);
}

/** Frees the disk space of whatever is no longer needed; what is still held open is left behind. */
function removeLeftovers(activation: Activation): void {
  const { at, pending } = activation;
  for (const folder of [at.previous, at.failed, join(at.work, pending.stageId)]) {
    try {
      rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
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

/** Undefined once the old version is back in place. */
async function goBack(
  activation: Activation,
  stopArgs: readonly string[],
): Promise<KeptReason | undefined> {
  const { at, ports } = activation;
  if ((await runInstalled(activation, ["stop", ...stopArgs])) !== 0)
    return { reason: "stop-failed" };
  try {
    rmSync(at.failed, { recursive: true, force: true, maxRetries: 3 });
    repointShims(at, ports);
    await renamePatiently(at.installed, at.failed, ports);
  } catch (error) {
    restoreShims(at, ports);
    return failedMove(error);
  }
  await moveInto(activation, at.previous);
  restoreShims(at, ports);
  return undefined;
}

const KEPT_BECAUSE: Readonly<Record<KeptReason["reason"], string>> = {
  "stores-migrated":
    "Your data was already converted for this version, so Keiko stays on it. Run `keiko start` again.",
  "stop-failed": "It could not be stopped. Run `keiko stop`, then `keiko start`.",
  "switch-failed":
    "The previous version could not be put back, so Keiko stays on this one. Run `keiko start` again.",
  "files-in-use":
    "Another program is using its files, so the previous version could not be put back. Run `keiko start` again.",
};

function keepAfterFailedStart(activation: Activation, { reason, failureCode }: KeptReason): void {
  finish(activation, "kept-after-failed-start", reason, failureCode);
  activation.ports.print(
    `Keiko ${activation.pending.targetVersion} did not start in time. ${KEPT_BECAUSE[reason]}`,
  );
}

function stateDirArgs(args: readonly string[], env: NodeJS.ProcessEnv): readonly string[] {
  return ["--state-dir", stateDirOf(args, env)];
}

async function startAndProve(activation: Activation, args: readonly string[]): Promise<number> {
  const { ports, pending } = activation;
  const files = storeFiles(stateDirOf(args, ports.env), ports.env);
  const before = await storeVersions(files, ports);
  // The started Keiko reads it and closes the update; a failed start replaces it below.
  writeResult(activation, "activated", "none");
  const code = await runInstalled(activation, args);
  // A person's Ctrl-C or a signal says nothing about the version: the next start proves it.
  if (code === undefined) return 130;
  if (code === 0) {
    forgetPending(activation);
    removeLeftovers(activation);
    ports.print(`Keiko was updated from ${pending.fromVersion} to ${pending.targetVersion}.`);
    return 0;
  }
  const kept: KeptReason | undefined = (await storesMigrated(before, ports))
    ? { reason: "stores-migrated" }
    : await goBack(activation, stateDirArgs(args, ports.env));
  if (kept !== undefined) {
    keepAfterFailedStart(activation, kept);
    return code;
  }
  finish(activation, "rolled-back", "start-failed");
  removeLeftovers(activation);
  ports.print(
    `Keiko ${pending.targetVersion} did not start. Keiko went back to ${pending.fromVersion}; nothing was lost.`,
  );
  return (await runInstalled(activation, args)) ?? 130;
}

function isStart(args: readonly string[]): boolean {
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

function endWithoutSwitch(
  activation: Activation,
  { reason, failureCode }: Extract<SwitchState, { kind: "ended" }>,
): void {
  const { ports, pending } = activation;
  if (reason === "none") {
    finish(activation, "activated", reason);
  } else {
    finish(activation, "not-activated", reason, failureCode);
    ports.print(notSwitchedMessage(pending, reason));
  }
  removeLeftovers(activation);
}

/** Settles the folders; the exit code when this run also started the new version, else undefined. */
async function settle(
  activation: Activation,
  args: readonly string[],
): Promise<number | undefined> {
  const state = await settleFolders(activation, isStart(args));
  restoreShims(activation.at, activation.ports);
  if (state.kind === "ended") endWithoutSwitch(activation, state);
  return state.kind === "switched" && isStart(args) ? startAndProve(activation, args) : undefined;
}

async function settleLocked(
  at: PackageLocations,
  args: readonly string[],
  ports: ActivatorPorts,
): Promise<number | undefined> {
  const pending = readPendingActivation(at.work);
  if (pending === undefined) {
    restoreShims(at, ports);
    return undefined;
  }
  const staged = stagedPackageRoot(at.work, pending.stageId, ports.platform);
  return settle({ at, pending, staged, ports, startedAt: ports.now() }, args);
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
  if (!(await acquireLock(work, ports))) {
    ports.print("Another Keiko start is finishing an update. Try again in a moment.");
    return 1;
  }
  let code: number | undefined;
  try {
    code = await settleLocked(at, args, ports);
  } finally {
    releaseLock(work);
  }
  // Any other command runs without the lock: it may live as long as the person wants it to.
  return code ?? (await ports.runKeiko(join(at.installed, ...CLI_PATH), args, ports.env)) ?? 130;
}

// ─── Production ports ───────────────────────────────────────────────────────────────────────────

function runKeikoProcess(
  cli: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<number | undefined> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [cli, ...args], { env, stdio: "inherit" });
    child.once("error", () => {
      resolveRun(1);
    });
    child.once("exit", (code, signal) => {
      resolveRun(signal === null ? (code ?? 1) : undefined);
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
