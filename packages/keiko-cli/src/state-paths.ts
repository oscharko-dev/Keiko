// Shared resolution of Keiko's runtime state directory and the set of files Keiko
// itself writes there. Consumed by `keiko uninstall` (to reverse them) and
// `keiko repair` (to detect and clean stale ones). Resolution mirrors `lifecycle.ts`
// (`--state-dir` > KEIKO_STATE_DIR > <cwd>/.keiko) so `start`, `uninstall`, and
// `repair` all operate on the same directory.
//
// DELETION SAFETY CONTRACT: callers remove ONLY the explicitly enumerated state
// artifacts below (the fixed `KEIKO_STATE_FILES` plus the launcher's
// `.launcher-state-*` mkdtemp dirs) and then rmdir the state directory when it is
// empty. Nothing here recursively deletes an arbitrary directory, so a mis-pointed
// `--state-dir`/KEIKO_STATE_DIR can never escalate into data loss outside Keiko's
// own files.

import { UNINSTALL_JOURNAL_FILE } from "./uninstall-journal.js";
import { isProcessAlive, isProcessId } from "@oscharko-dev/keiko-security/process-scope";
import { isKeikoUiLaunchId } from "@oscharko-dev/keiko-contracts/runtime/ui-launch";
import {
  isMemoryAuditDayId,
  isMemoryAuditScopeFile,
  MEMORY_AUDIT_NAMESPACE,
} from "@oscharko-dev/keiko-contracts/runtime/evidence";
import {
  isOperatorCapabilityFileName,
  operatorCapabilityStagingFileNameIn,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
export {
  KEIKO_UI_LAUNCH_ID_ENV,
  UI_LAUNCH_ID_FLAG,
  isKeikoUiLaunchId,
} from "@oscharko-dev/keiko-contracts/runtime/ui-launch";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
  writeFileSync,
} from "node:fs";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, posix, resolve, sep, win32 } from "node:path";
import { atomicPublishRename } from "@oscharko-dev/keiko-security/fs-atomic-rename";
import {
  SUPPORT_INCIDENT_DIRECTORY_NAME,
  SUPPORT_REPORT_DIRECTORY_NAME,
  isSupportReportFileName,
  isActivityLogOwnedFileName,
  parseSupportIncidentFileName,
  isActivityLogCorrelationId,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import {
  assertValidRunId,
  BROWSER_HANDOFF_DIRECTORY_NAME,
  isBrowserHandoffPageName,
} from "@oscharko-dev/keiko-security";
import { isLauncherSecretFileName } from "./launcher-handoff-file.js";
import { isSafeArtifactStageFileName } from "@oscharko-dev/keiko-security/fs-hardening";
import {
  assertRealpathContained,
  entryAt,
  linksStayWithin,
  resolveWithExistingAncestor,
} from "./launcher-paths.js";
import {
  ACTIVITY_LOG_MANIFEST_DIRECTORY_NAME,
  isSegmentManifestFileName,
} from "@oscharko-dev/keiko-activity-log/reader";
import { LauncherError } from "./launcher-platforms.js";

export const DEFAULT_STATE_DIR_NAME = ".keiko";
export const DEFAULT_UI_STATE_SUBDIR = "ui";

export function defaultUiDataDir(stateDir: string): string {
  return join(stateDir, DEFAULT_UI_STATE_SUBDIR);
}

export const ATLASSIAN_CREDENTIALS_VAULT = "atlassian-connector-credentials.vault";
export const ATLASSIAN_CREDENTIALS_KEYFILE = "atlassian-connector-credentials-vault.key";
export const ATLASSIAN_CREDENTIALS_METADATA = "atlassian-connector-credentials.metadata.json";
export const ATLASSIAN_CREDENTIAL_ARTIFACTS = [
  ATLASSIAN_CREDENTIALS_VAULT,
  ATLASSIAN_CREDENTIALS_KEYFILE,
  ATLASSIAN_CREDENTIALS_METADATA,
] as const;
const ATLASSIAN_CREDENTIAL_ARTIFACT_SET: ReadonlySet<string> = new Set(
  ATLASSIAN_CREDENTIAL_ARTIFACTS,
);

// Runtime files Keiko writes under the state dir. `ui.pid`/`ui.log`/`ui.shutdown`
// come from `lifecycle.ts` (the shutdown request is the Windows-safe graceful
// channel — issue #3351); `launcher-state.json` from `launcher-state.ts`; portable
// install attestation from `portable.ts`.
export const UI_SHUTDOWN_REQUEST_FILE = "ui.shutdown";
export const UI_BROWSER_OPEN_REQUEST_FILE = "ui.browser-open";

// The starting UI process's sign of life for its launcher (#4358, ui-startup-progress.ts).
export const UI_STARTUP_PROGRESS_STATE_FILE = "ui.starting";

// What the last server could not end for certain when it stopped: `keiko stop` names it (#4966).
const UI_OPEN_PROGRAMS_FILE = "ui.open-programs";

// The latest order of the folder launcher's starts since the last stop (launch-order.ts, ADR-0121
// D9): a fenced stop leaves Keiko open when a start came after it.
export const UI_LAUNCH_ORDER_FILE = "ui.launch-order";

// The random id that, listed in the person's profile, marks a state folder as one Keiko made
// (state-folder-trust.ts), and the file that keeps the folder out of a repository.
export const STATE_ID_FILE = "state-id";
export const STATE_IGNORE_FILE = ".gitignore";
export const STATE_IGNORE_TEXT =
  "# Written by Keiko: nothing in this folder belongs in a repository.\n*\n";
export const STATE_ID_PATTERN = /^[0-9a-f]{64}$/u;
// The profile's list of the folders Keiko remembers.
export const TRUSTED_FOLDERS_FILE = "trusted-folders";

const LIFECYCLE_FILE_NAMES = [
  STATE_ID_FILE,
  STATE_IGNORE_FILE,
  TRUSTED_FOLDERS_FILE,
  "ui.pid",
  "ui.log",
  UI_SHUTDOWN_REQUEST_FILE,
  UI_BROWSER_OPEN_REQUEST_FILE,
  UI_STARTUP_PROGRESS_STATE_FILE,
  UI_OPEN_PROGRAMS_FILE,
  UI_LAUNCH_ORDER_FILE,
] as const;
const LAUNCHER_FILE_NAMES = [
  "launcher-state.json",
  "portable-install-state.json",
  UNINSTALL_JOURNAL_FILE,
] as const;
export const KEIKO_STATE_FILES = [...LIFECYCLE_FILE_NAMES, ...LAUNCHER_FILE_NAMES] as const;

const LAUNCH_ORDER_PATTERN = /^\d{1,16}$/u;
const LAUNCH_ORDER_STAGING_SUFFIX = /^\.[0-9a-f]{16}\.tmp$/u;

/** A launch order or fence as the launcher passes it: whole milliseconds, a safe integer. */
export function parseLaunchOrder(raw: string): number | null {
  if (!LAUNCH_ORDER_PATTERN.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

function isLaunchOrderArtifact(name: string): boolean {
  if (name === UI_LAUNCH_ORDER_FILE) return true;
  return (
    name.startsWith(UI_LAUNCH_ORDER_FILE) &&
    LAUNCH_ORDER_STAGING_SUFFIX.test(name.slice(UI_LAUNCH_ORDER_FILE.length))
  );
}

// `launcher-state.ts` writes ephemeral mkdtemp dirs with this prefix during atomic
// state saves; a crash can leave one behind, so uninstall/repair sweep them by prefix.
const LAUNCHER_STATE_TMP_PREFIX = ".launcher-state-";
// KEIKO-0333 (PR-review follow-up): portable-registration.ts writes atomic-save temp dirs
// with this prefix. Register them under the same "launcher" subtree so a crash leaves a
// classifiable stub that repair/uninstall can sweep instead of retaining as customer data.
const PORTABLE_REGISTRATION_TMP_PREFIX = ".portable-registration-";

// Resolves the state directory the same way `keiko start` does. An explicit
// `--state-dir` argument wins, then `KEIKO_STATE_DIR`, then `<cwd>/.keiko`; an empty value of either
// names no folder. Relative
// values resolve against `cwd`. The result is one spelling, so that what is judged (a link, a
// folder below it) and what is then read or written are the same path: a trailing separator would
// make `lstat` follow the link it is asked about.
export function resolveStateDir(cwd: string, env: EnvSource, stateDirArg?: string): string {
  const named = env.KEIKO_STATE_DIR === "" ? undefined : env.KEIKO_STATE_DIR;
  const value =
    stateDirArg !== undefined && stateDirArg.length > 0
      ? stateDirArg
      : (named ?? DEFAULT_STATE_DIR_NAME);
  return resolve(cwd, value);
}

// Keiko keeps no data on the drive whose top folder (`/`, `C:\`) it starts from: every folder there is
// inside the start folder, and `.keiko` in the top folder itself is refused as well. The refusal names
// the step that helps: with the default place any other folder does, but a folder the person named
// (`chosen`) must not lie inside the new start folder either.
function topFolderRefusal(cwd: string, chosen?: string): string | undefined {
  const startFolder = resolve(cwd);
  if (dirname(startFolder) !== startFolder) return undefined;
  const step =
    chosen === undefined
      ? "another folder, for example your home folder"
      : `a folder that does not contain ${chosen}`;
  return `keiko: Keiko cannot keep its data on a drive when it is started from the top folder of that drive (${startFolder}). Change to ${step}, and run the command again.`;
}

// Home-contained variant of `resolveStateDir` (#KEIKO-0330). When the state dir comes
// from an explicit `--state-dir` argument or `KEIKO_STATE_DIR`, its resolved realpath
// MUST live under the user's homedir or equal the default `<cwd>/.keiko`. Native restarts
// make that already-selected workspace state explicit, including on external local volumes.
// That default must remain inside the canonical selected cwd, including existing ancestors.
// Refusing violates a fail-closed contract with the
// operator: without this guard, an attacker who can plant the env var (wrapper script
// in PATH, dev-container `.env`, exported in a parent shell) can steer the pid file
// (fed to `process.kill`) and the append-mode log file to any user-writable path.
// Callers that need the raw (unchecked) resolution stay on `resolveStateDir`; every
// path that ends up mkdir-ing / writing / spawning the state dir must go through this
// helper. Shared by `keiko launcher` (launcher.ts) and `keiko start|stop|status|restart`
// (lifecycle.ts) — see ADR-0024 §9 / #125 audit findings F4.
export function resolveContainedStateDir(
  cwd: string,
  env: EnvSource,
  home: string,
  stateDirArg?: string,
): string {
  const explicit = explicitStateDirSource(env, stateDirArg);
  const selected = explicit ?? { source: "default state directory", value: DEFAULT_STATE_DIR_NAME };
  const resolved = resolve(cwd, selected.value);
  const workspaceBound = resolved === resolve(cwd, DEFAULT_STATE_DIR_NAME);
  try {
    assertStateDirContained(cwd, home, resolved);
  } catch (e) {
    if (e instanceof LauncherError && e.code === "PATH_ESCAPE") {
      throw new LauncherError(
        "STATE_DIR_ESCAPE",
        (workspaceBound ? topFolderRefusal(cwd) : undefined) ??
          `keiko: ${selected.source} resolves outside ${workspaceBound ? "the selected working directory" : "the user's home directory"}; refusing to proceed.`,
      );
    }
    throw e;
  }
  return resolved;
}

// A cloned folder or an unpacked archive can carry a `.keiko` that is a link. Its text is judged
// before anything resolves it. A folder the person named is their own choice and may be a link.
function assertStateDirContained(cwd: string, home: string, stateDir: string): void {
  const workspaceBound = stateDir === resolve(cwd, DEFAULT_STATE_DIR_NAME);
  if (workspaceBound && !linksStayWithin(cwd, stateDir)) {
    throw new LauncherError("PATH_ESCAPE", "keiko: the state directory leads out of its folder.");
  }
  assertRealpathContained(workspaceBound ? cwd : home, stateDir);
}

function foldedForPlatform(value: string, platform: NodeJS.Platform): string {
  return platform === "win32" || platform === "darwin"
    ? value.normalize("NFC").toLowerCase()
    : value;
}

/**
 * Whether `target` is `root` or lies below it, spelled as the platform's filesystem identity sees it
 * (case-insensitive on win32 and darwin, like the UI process's own check). `relative` carries the
 * comparison, so a root that already ends in a separator (a drive or filesystem root) works.
 */
export function pathInsideRoot(root: string, target: string, platform: NodeJS.Platform): boolean {
  const api = platform === "win32" ? win32 : posix;
  const rel = api.relative(foldedForPlatform(root, platform), foldedForPlatform(target, platform));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${api.sep}`) && !api.isAbsolute(rel));
}

/**
 * The UI process's rule for where its data may live: inside the start folder only below its
 * `.keiko`. On darwin the `.keiko` segment itself must be spelled exactly (a case-sensitive volume
 * holds `.KEIKO` as another folder); win32 accepts any case.
 */
export function stateDirInsideStartFolder(
  startFolder: string,
  stateDir: string,
  platform: NodeJS.Platform,
): boolean {
  if (!pathInsideRoot(startFolder, stateDir, platform)) return false;
  const api = platform === "win32" ? win32 : posix;
  const runtimeRoot = api.join(startFolder, DEFAULT_STATE_DIR_NAME);
  if (!pathInsideRoot(runtimeRoot, stateDir, platform)) return true;
  if (platform !== "darwin") return false;
  const below = stateDir.slice(startFolder.length).replace(/^[\\/]+/u, "");
  return below.split(api.sep)[0] !== DEFAULT_STATE_DIR_NAME;
}

/**
 * The UI process admits its data below the start folder's `.keiko` by the path's spelling, so a
 * `.keiko` that is a link to another folder inside the start folder still holds the state
 * directory. Only the canonical comparison decides every other placement.
 */
function spelledBelowRuntimeRoot(
  cwd: string,
  stateDir: string,
  platform: NodeJS.Platform,
): boolean {
  const startFolder = resolve(cwd);
  const state = resolve(stateDir);
  return (
    pathInsideRoot(startFolder, state, platform) &&
    !stateDirInsideStartFolder(startFolder, state, platform)
  );
}

/**
 * The UI process keeps its data out of the folder it starts in, apart from that folder's `.keiko`
 * ("KEIKO_UI_DATA_DIR must not be inside the current workspace"), and its data lives in the state
 * directory unless `KEIKO_UI_DATA_DIR` names another one, which must then be absolute and free of NUL bytes. A data folder
 * it refuses was refused only after `keiko start` had spawned it, so the launcher could report
 * nothing but "Keiko stopped while it was starting", and every retry failed the same way (#4491).
 * It is refused here, with its reason, before anything starts.
 */
export function assertStateDirOutsideStartFolder(
  cwd: string,
  stateDir: string,
  env: EnvSource,
): void {
  const uiDataDir = env.KEIKO_UI_DATA_DIR;
  const named = typeof uiDataDir === "string" && uiDataDir.length > 0;
  const dataDir = named ? uiDataDir : stateDir;
  const label = named ? "KEIKO_UI_DATA_DIR" : "the state directory";
  if (!isAbsolute(dataDir) || dataDir.includes("\0")) {
    throw new LauncherError(
      "UI_DATA_DIR_INVALID",
      `keiko: ${label} must be an absolute path without NUL bytes; refusing to proceed.`,
    );
  }
  if (spelledBelowRuntimeRoot(cwd, dataDir, process.platform)) return;
  if (
    !stateDirInsideStartFolder(
      resolveWithExistingAncestor(cwd),
      resolveWithExistingAncestor(dataDir),
      process.platform,
    )
  ) {
    return;
  }
  throw new LauncherError(
    "STATE_DIR_IN_START_FOLDER",
    topFolderRefusal(cwd, label) ??
      `keiko: ${label} lies inside the folder Keiko starts from, where Keiko keeps no data. Choose a folder outside it, or its ${DEFAULT_STATE_DIR_NAME} folder; refusing to proceed.`,
  );
}

/**
 * The Activity Log is never written through a link: following one can contact a network share. The
 * UI process does not run without its log, so a linked `logs` folder is refused before it starts,
 * by its own entry, with the step that helps.
 */
export function assertLogsFolderIsNoLink(stateDir: string): void {
  const logs = join(stateDir, "logs");
  if (entryAt(logs)?.isSymbolicLink() !== true) return;
  throw new LauncherError(
    "LOGS_FOLDER_LINKED",
    `keiko: Keiko was not started: its logs folder ${logs} is a link, and Keiko writes its log only into a real folder. Remove or rename the link and start Keiko again. Keiko then creates the folder itself; the place the link leads to stays as it is.`,
  );
}

/** Everything a start checks about its folders before it launches the UI process. */
export function assertStartFolders(cwd: string, stateDir: string, env: EnvSource): void {
  assertStateDirOutsideStartFolder(cwd, stateDir, env);
  assertLogsFolderIsNoLink(stateDir);
}

/** The closed launch failure reason of a placement refusal, or undefined for any other error. */
export function placementRefusalReason(
  code: string,
): "state-dir-in-start-folder" | "state-dir" | undefined {
  if (code === "STATE_DIR_IN_START_FOLDER") return "state-dir-in-start-folder";
  if (code === "UI_DATA_DIR_INVALID" || code === "LOGS_FOLDER_LINKED") return "state-dir";
  return undefined;
}

function explicitStateDirSource(
  env: EnvSource,
  stateDirArg?: string,
): { readonly source: string; readonly value: string } | undefined {
  if (stateDirArg !== undefined && stateDirArg.length > 0) {
    return { source: "--state-dir", value: stateDirArg };
  }
  // KEIKO-0553: no `?? process.env.X` fallback — callers own their EnvSource. Every
  // production caller threads an env through (launcher.ts, lifecycle.ts); a test that
  // passes `{}` MUST be able to suppress an ambient KEIKO_STATE_DIR that would otherwise
  // steer the pid/log/state files outside the user's homedir (F4).
  const fromEnv = env.KEIKO_STATE_DIR;
  if (typeof fromEnv === "string" && fromEnv.length > 0) {
    return { source: "KEIKO_STATE_DIR", value: fromEnv };
  }
  return undefined;
}

// #2906 round 3 (comment 3865273699): the descriptor-safe pid-read invariant, formerly
// duplicated as `lifecycle.ts`'s own private `readPid` while THIS function (reached by
// `classifyPid`, and therefore by `keiko uninstall --force` and `keiko repair` too) still
// followed `existsSync`/`readFileSync` — a symlinked `ui.pid` could steer those commands at an
// unrelated process even though `keiko start`/`stop`/`status`/`restart` were already hardened.
// `lifecycle.ts` now imports and reuses this SAME implementation instead of keeping a second
// copy, so every consumer gets the identical guarantee:
//   * O_NOFOLLOW makes the symlink check and the read the SAME syscall on POSIX — a symlink at
//     the final path component fails ELOOP, whether it was there from the start or planted a
//     moment before this call.
//   * O_NOFOLLOW alone does not refuse a HARD LINK (a hard link has no symlink component), so
//     `assertRegularSingleLinkFile` independently verifies the OPENED descriptor is a regular,
//     single-link file before its content is trusted.
//   * O_NONBLOCK keeps a planted FIFO from hanging this call indefinitely.
//   * Windows has no O_NOFOLLOW; `assertNotSymlink` is the documented, residual-TOCTOU fallback.
export function assertNotSymlink(path: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) {
      throw new Error(`keiko: refusing to use symlinked ${path}`);
    }
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return; // path does not exist yet — nothing to follow
    }
    throw error;
  }
}

export function openPidFileNoFollow(path: string, flags: number): number {
  const nofollow = (fsConstants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  const nonblock = (fsConstants as { O_NONBLOCK?: number }).O_NONBLOCK ?? 0;
  if (nofollow === 0) assertNotSymlink(path);
  return openSync(path, flags | nofollow | nonblock, 0o600);
}

// Defense in depth beyond O_NOFOLLOW/O_EXCL: neither refuses a HARD LINK, so every reader and
// writer independently verifies the descriptor it actually opened is a regular, SINGLE-LINK
// file — never trusting or writing through a hard-linked inode — before doing anything with it.
export function assertRegularSingleLinkFile(fd: number, path: string): void {
  const stats = fstatSync(fd);
  if (!stats.isFile() || stats.nlink !== 1) {
    throw new Error(`keiko: refusing to use non-regular or hard-linked ${path}`);
  }
}

function isFsCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

// Exclusive create of a pid-shaped regular single-link file. Shared by `ui.pid` (lifecycle
// start) and `ui.shutdown` (graceful stop request, issue #3351): both are a decimal pid plus
// a newline, both must refuse a symlink/hard-link/FIFO, and neither may truncate an existing
// inode. On EEXIST the NAME is unlinked (never a hard-linked target's content) and exclusive
// create is retried once; a second collision fails closed.
function createExclusivePidFileSlot(path: string): number {
  const exclusive = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL;
  try {
    return openPidFileNoFollow(path, exclusive);
  } catch (error) {
    if (!isFsCode(error, "EEXIST")) throw error;
  }
  rmSync(path, { force: true });
  return openPidFileNoFollow(path, exclusive);
}

export interface PidRecord {
  readonly pid: number;
  readonly launchId?: string | undefined;
  readonly browserOpenSupported?: true;
  readonly nativeAppRuntime?: true;
}

/** `empty`: a write that ran out of disk or power before it named a process. It tracks nothing. */
export type UiLifecycleTracking =
  | { readonly kind: "absent" | "empty" | "unknown" }
  | { readonly kind: "starting"; readonly launchId: string }
  | { readonly kind: "process"; readonly record: PidRecord };

const NATIVE_UI_START_PREFIX = "native-app-starting-v1\n";

export function writePendingUiLaunch(path: string, launchId: string): void {
  if (!isKeikoUiLaunchId(launchId)) throw new TypeError("Invalid UI launch identity");
  const contents = `${NATIVE_UI_START_PREFIX}${launchId}\n`;
  const descriptor = openPidFileNoFollow(
    path,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
  );
  try {
    assertRegularSingleLinkFile(descriptor, path);
    if (writeSync(descriptor, contents, null, "utf8") !== Buffer.byteLength(contents))
      throw new Error("Incomplete UI start reservation");
    fsyncSync(descriptor);
  } catch (error) {
    const held = fstatSync(descriptor),
      named = lstatSync(path);
    if (held.dev !== named.dev || held.ino !== named.ino || named.nlink !== 1 || !named.isFile())
      throw new Error("Unstarted UI reservation changed", { cause: error });
    rmSync(path);
    throw error;
  } finally {
    closeSync(descriptor);
  }
  syncPidDirectory(path);
}

/** The lifecycle guard must be held while retiring or replacing a pending attempt. */
export function removePendingUiLaunch(path: string, launchId: string): boolean {
  const tracking = readUiLifecycleTracking(path);
  if (tracking.kind !== "starting" || tracking.launchId !== launchId) return false;
  rmSync(path);
  return true;
}

export function writeExclusivePidFile(
  path: string,
  pid: number,
  launchId?: string,
  browserOpenSupported = false,
  nativeAppRuntime = false,
): void {
  const capability = browserOpenSupported && launchId !== undefined ? "browser-open-v1\n" : "";
  const owner = nativeAppRuntime && launchId !== undefined ? "native-app-v1\n" : "";
  const contents = `${encodePidFile(pid, launchId)}${capability}${owner}`;
  if (!nativeAppRuntime) {
    writeExclusiveStateFile(path, contents);
    return;
  }
  if (!isProcessId(pid) || !isKeikoUiLaunchId(launchId))
    throw new TypeError("Invalid native UI process identity");
  publishNativePidFile(path, contents, pid, launchId);
}

function nativePidSlotMatches(path: string, pid: number, launchId: string): boolean {
  const tracking = readUiLifecycleTracking(path);
  if (tracking.kind === "absent") return true;
  if (tracking.kind === "starting") return tracking.launchId === launchId;
  return (
    tracking.kind === "process" &&
    tracking.record.nativeAppRuntime === true &&
    tracking.record.pid === pid &&
    tracking.record.launchId === launchId
  );
}

function syncPidDirectory(path: string): void {
  if (process.platform === "win32") return;
  const directory = openSync(
    dirname(path),
    fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
  );
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

/** Every byte or an error: a full disk may take only the first part of a write. */
function writeWhole(fd: number, contents: string): void {
  const bytes = Buffer.from(contents);
  let offset = 0;
  while (offset < bytes.length) {
    const count = writeSync(fd, bytes, offset, bytes.length - offset);
    if (count <= 0) throw new Error("Incomplete UI process record");
    offset += count;
  }
}

function writeCompletePidRecord(path: string, contents: string): void {
  const fd = openPidFileNoFollow(
    path,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
  );
  try {
    assertRegularSingleLinkFile(fd, path);
    writeWhole(fd, contents);
    if (process.platform !== "win32" && (fstatSync(fd).mode & 0o777) !== 0o600)
      throw new Error("Native UI process record is not private");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function publishNativePidFile(path: string, contents: string, pid: number, launchId: string): void {
  if (!nativePidSlotMatches(path, pid, launchId)) throw new Error("Native UI reservation changed");
  const temporary = mkdtempSync(join(dirname(path), LAUNCHER_STATE_TMP_PREFIX));
  const record = join(temporary, "ui.pid");
  try {
    writeFileSync(join(temporary, STAGING_OWNERSHIP_MARKER), "", { mode: 0o600, flag: "wx" });
    writeCompletePidRecord(record, contents);
    if (!nativePidSlotMatches(path, pid, launchId))
      throw new Error("Native UI reservation changed");
    atomicPublishRename(record, path, { rename: renameSync });
    syncPidDirectory(path);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function writeExclusiveStateFile(path: string, contents: string): void {
  const fd = createExclusivePidFileSlot(path);
  try {
    assertRegularSingleLinkFile(fd, path);
    writeWhole(fd, contents);
  } catch (error) {
    // A cut-off record names nobody, and a later command could not tell what it stood for.
    closeSync(fd);
    rmSync(path, { force: true });
    throw error;
  }
  closeSync(fd);
}

function encodePidFile(pid: number, launchId: string | undefined): string {
  if (launchId === undefined) return `${String(pid)}\n`;
  return `${String(pid)}\n${launchId}\n`;
}

export function shutdownRequestPath(stateDir: string): string {
  return join(stateDir, UI_SHUTDOWN_REQUEST_FILE);
}

export function writeShutdownRequest(stateDir: string, pid: number, launchId?: string): void {
  writeExclusivePidFile(shutdownRequestPath(stateDir), pid, launchId);
}

/** The running launcher opens the browser itself; this request never contains a secret. */
export function writeBrowserOpenRequest(
  stateDir: string,
  pid: number,
  launchId: string,
  correlationId?: string,
  host?: "127.0.0.1" | "localhost",
): void {
  if (
    !isKeikoUiLaunchId(launchId) ||
    (correlationId !== undefined && !isActivityLogCorrelationId(correlationId))
  ) {
    throw new TypeError("Browser request identity is invalid.");
  }
  writeExclusiveStateFile(
    join(stateDir, UI_BROWSER_OPEN_REQUEST_FILE),
    `${encodePidFile(pid, launchId)}${correlationId ?? ""}\n${host ?? ""}\n`,
  );
}

interface BrowserRequestIdentity {
  readonly correlationId?: string;
  readonly requestFingerprint?: string;
}

export type BrowserOpenRequestOutcome =
  | { readonly state: "absent" }
  | ({
      readonly state: "refused";
      readonly reason: "unsafe-request" | "invalid-request" | "identity-mismatch";
    } & BrowserRequestIdentity)
  | ({ readonly state: "failed" } & BrowserRequestIdentity)
  | ({
      readonly state: "accepted";
      readonly host?: "127.0.0.1" | "localhost";
    } & BrowserRequestIdentity);

export function takeBrowserOpenRequest(
  stateDir: string,
  pid: number,
  launchId: string,
  onFailure?: (error: unknown) => void,
): BrowserOpenRequestOutcome {
  const path = join(stateDir, UI_BROWSER_OPEN_REQUEST_FILE);
  const record = readBrowserRequest(path, pid, launchId, onFailure);
  if (
    record.state === "absent" ||
    (record.state === "refused" && record.reason === "unsafe-request")
  )
    return record;
  try {
    rmSync(path, { force: true });
    return record;
  } catch (error) {
    reportBrowserRequestFailure(onFailure, error);
    return record.state === "accepted" ? { ...record, state: "failed" } : record;
  }
}

function readBrowserRequest(
  path: string,
  pid: number,
  launchId: string,
  onFailure: ((error: unknown) => void) | undefined,
): Exclude<BrowserOpenRequestOutcome, { state: "failed" }> {
  let fd: number;
  try {
    fd = openPidFileNoFollow(path, fsConstants.O_RDONLY);
  } catch (error) {
    if (isFsCode(error, "ENOENT")) return { state: "absent" };
    reportBrowserRequestFailure(onFailure, error);
    return { state: "refused", reason: "unsafe-request" };
  }
  let requestFingerprint: string | undefined;
  try {
    assertRegularSingleLinkFile(fd, path);
    const stat = fstatSync(fd);
    requestFingerprint = createHash("sha256")
      .update(
        JSON.stringify([stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size, stat.mode]),
      )
      .digest("hex");
    if (!isOwnerPrivateDescriptor(fd))
      return { state: "refused", reason: "unsafe-request", requestFingerprint };
    const buffer = Buffer.alloc(256);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes === 0) return { state: "absent" };
    if (bytes === buffer.length)
      return { state: "refused", reason: "invalid-request", requestFingerprint };
    return {
      ...parseBrowserRequest(buffer.subarray(0, bytes).toString("utf8"), pid, launchId),
      requestFingerprint,
    };
  } catch (error) {
    reportBrowserRequestFailure(onFailure, error);
    return {
      state: "refused",
      reason: "unsafe-request",
      ...(requestFingerprint === undefined ? {} : { requestFingerprint }),
    };
  } finally {
    closeSync(fd);
  }
}

function reportBrowserRequestFailure(
  onFailure: ((error: unknown) => void) | undefined,
  error: unknown,
): void {
  onFailure?.(error);
}

function parseBrowserRequest(
  raw: string,
  pid: number,
  launchId: string,
): Exclude<BrowserOpenRequestOutcome, { state: "absent" | "failed" }> {
  const lines = raw.split("\n");
  const record = parsePidRecord(`${lines.slice(0, 2).join("\n")}\n`);
  const metadata = browserRequestMetadata(lines);
  if (metadata === undefined || record?.launchId === undefined) {
    return { state: "refused", reason: "invalid-request" };
  }
  if (record.pid !== pid || record.launchId !== launchId)
    return {
      state: "refused",
      reason: "identity-mismatch",
      ...(metadata.correlationId === undefined ? {} : { correlationId: metadata.correlationId }),
    };
  return {
    state: "accepted",
    ...metadata,
  };
}

function browserRequestMetadata(lines: readonly string[]):
  | {
      readonly correlationId?: string;
      readonly host?: "127.0.0.1" | "localhost";
    }
  | undefined {
  const correlationId = optionalRequestValue(lines[2]);
  const host = optionalRequestValue(lines[3]);
  if (
    lines.length > 5 ||
    optionalRequestValue(lines[4]) !== undefined ||
    (correlationId !== undefined && !isActivityLogCorrelationId(correlationId))
  )
    return undefined;
  if (host !== undefined && host !== "127.0.0.1" && host !== "localhost") return undefined;
  return {
    ...(correlationId === undefined ? {} : { correlationId }),
    ...(host === undefined ? {} : { host }),
  };
}

function optionalRequestValue(value: string | undefined): string | undefined {
  return value === "" ? undefined : value;
}

export function peekShutdownRequest(stateDir: string, pid: number, launchId?: string): boolean {
  const record = readPidRecord(shutdownRequestPath(stateDir));
  if (record === undefined) return false;
  if (launchId !== undefined && launchId.length > 0 && record.launchId !== undefined) {
    return record.launchId === launchId;
  }
  return record.pid === pid;
}

export function clearShutdownRequest(stateDir: string): void {
  unlinkOwnedPidShapedName(shutdownRequestPath(stateDir), true);
}

export function removeStaleShutdownRequest(stateDir: string): void {
  unlinkOwnedPidShapedName(shutdownRequestPath(stateDir), false);
}

// Bounded like every file of this family (MAX_PID_FILE_BYTES): the first ids are enough to act on.
const MAX_OPEN_PROGRAM_IDS = 8;

/** Left by the ending server; the ids only, never a name, a path or a command line. */
export function writeOpenPrograms(stateDir: string, processIds: readonly number[]): void {
  const ids = processIds.slice(0, MAX_OPEN_PROGRAM_IDS).map(String).join(" ");
  writeExclusiveStateFile(join(stateDir, UI_OPEN_PROGRAMS_FILE), `open-programs ${ids}\n`);
}

/** Undefined without a readable note; an empty list when the server knew no process id. */
export function readOpenPrograms(stateDir: string): readonly number[] | undefined {
  try {
    const text = readLifecycleStateText(join(stateDir, UI_OPEN_PROGRAMS_FILE), false);
    const match = /^open-programs ((?:\d+(?: \d+)*)?)\n$/u.exec(text ?? "");
    if (match?.[1] === undefined) return undefined;
    return match[1].split(" ").map(Number).filter(isProcessId);
  } catch {
    // Absent on every ordinary stop. An unreadable note is optional advice, never a reason to fail.
    return undefined;
  }
}

export function clearOpenPrograms(stateDir: string): void {
  unlinkOwnedPidShapedName(join(stateDir, UI_OPEN_PROGRAMS_FILE), true);
}

function unlinkOwnedPidShapedName(path: string, ignoreDirectory: boolean): void {
  try {
    rmSync(path, { force: true });
  } catch (error) {
    // Node 24 reports a directory unlink as ERR_FS_EISDIR (legacy EISDIR is kept).
    if (ignoreDirectory && (isFsCode(error, "EISDIR") || isFsCode(error, "ERR_FS_EISDIR"))) {
      return;
    }
    throw error;
  }
}

export function removePidFileIfMatches(path: string, pid: number, launchId?: string): boolean {
  const record = readPidRecord(path);
  if (!pidRecordMatches(record, pid, launchId)) return false;
  rmSync(path, { force: true });
  return true;
}

function pidRecordMatches(
  record: PidRecord | undefined,
  pid: number,
  launchId: string | undefined,
): boolean {
  if (record === undefined) return false;
  if (record.pid !== pid) return false;
  if (launchId === undefined || record.launchId === undefined) return true;
  return record.launchId === launchId;
}

// Small bound on <stateDir>/ui.pid: decimal pid, optional 32-hex launch id, newlines.
const MAX_PID_FILE_BYTES = 128;

function parsePidRecord(raw: string): PidRecord | undefined {
  const lines = raw.split("\n");
  const pidLine = lines[0]?.trim();
  if (pidLine === undefined || !/^[1-9]\d*$/.test(pidLine)) return undefined;
  if (!isProcessId(Number(pidLine))) return undefined;
  const launchLine = lines[1];
  if (launchLine !== undefined && isKeikoUiLaunchId(launchLine)) {
    if (!raw.endsWith("\n")) return undefined;
    const capabilities = parsePidCapabilities(lines.slice(2).join("\n"));
    if (capabilities === undefined) return undefined;
    return {
      pid: Number(pidLine),
      launchId: launchLine,
      ...capabilities,
    };
  }
  return raw.trim() === pidLine ? { pid: Number(pidLine) } : undefined;
}

function parsePidCapabilities(
  suffix: string,
): Pick<PidRecord, "browserOpenSupported" | "nativeAppRuntime"> | undefined {
  switch (suffix) {
    case "":
      return {};
    case "browser-open-v1\n":
      return { browserOpenSupported: true };
    case "native-app-v1\n":
      return { nativeAppRuntime: true };
    case "browser-open-v1\nnative-app-v1\n":
      return { browserOpenSupported: true, nativeAppRuntime: true };
    default:
      return undefined;
  }
}

function readLifecycleStateText(
  path: string,
  ownerOnly: boolean,
  legacyPublic = false,
): string | undefined {
  const fd = openPidFileNoFollow(path, fsConstants.O_RDONLY);
  try {
    assertRegularSingleLinkFile(fd, path);
    const buffer = Buffer.alloc(MAX_PID_FILE_BYTES);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
    if (bytesRead === MAX_PID_FILE_BYTES) return undefined;
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    return lifecycleTextReadable(fd, text, ownerOnly, legacyPublic) ? text : undefined;
  } finally {
    closeSync(fd);
  }
}

function lifecycleTextReadable(
  fd: number,
  text: string,
  ownerOnly: boolean,
  legacyPublic: boolean,
): boolean {
  const requirePrivate =
    (ownerOnly && !legacyPublic) || (legacyPublic && text.includes("native-app"));
  return !requirePrivate || isOwnerPrivateDescriptor(fd);
}

export function readPidRecord(path: string, ownerOnly = false): PidRecord | undefined {
  try {
    const text = readLifecycleStateText(path, ownerOnly);
    return text === undefined ? undefined : parsePidRecord(text);
  } catch {
    return undefined;
  }
}

export function readUiLifecycleTracking(path: string): UiLifecycleTracking {
  let text: string | undefined;
  try {
    text = readLifecycleStateText(path, true, true);
  } catch (error) {
    if (isFsCode(error, "ENOENT")) return { kind: "absent" };
    throw error;
  }
  if (text === undefined) return { kind: "unknown" };
  if (text === "") return { kind: "empty" };
  if (text.startsWith(NATIVE_UI_START_PREFIX)) {
    const launchId = text.slice(NATIVE_UI_START_PREFIX.length, -1);
    return text.endsWith("\n") && isKeikoUiLaunchId(launchId)
      ? { kind: "starting", launchId }
      : { kind: "unknown" };
  }
  const record = parsePidRecord(text);
  return record === undefined ? { kind: "unknown" } : { kind: "process", record };
}

function isOwnerPrivateDescriptor(fd: number): boolean {
  const stats = fstatSync(fd);
  return (
    process.getuid === undefined || (stats.uid === process.getuid() && (stats.mode & 0o077) === 0)
  );
}

// Reads a pid file written by `lifecycle.ts`. Returns the integer pid, or undefined when the
// file is absent, unsafe (symlink / hard-link / FIFO / device), or does not contain a positive
// integer — see the invariant comment above.
export function readPidFile(path: string): number | undefined {
  return readPidRecord(path)?.pid;
}

// Persistent records and their liveness probes use the same coordinate. Unknown owners stay held.
export function defaultIsProcessAlive(pid: number): boolean {
  return isProcessAlive(pid);
}

export type PidState = "absent" | "stale" | "running" | "starting" | "unknown";

export interface PidClassification {
  readonly state: PidState;
  readonly pid: number | undefined;
  readonly launchId?: string | undefined;
  readonly nativeAppRuntime?: true;
}

// Classifies the UI pid file: `absent` (missing or malformed), `stale` (a pid is
// recorded but the process is gone), or `running` (recorded and alive). Reads the
// pid and launch id from one record so stop/uninstall cannot pair a stale pid with
// a replacement launch id.
export function classifyPid(
  pidFilePath: string,
  isAlive: (pid: number) => boolean,
): PidClassification {
  const tracking = readUiLifecycleTracking(pidFilePath);
  if (tracking.kind === "empty") return { state: "absent", pid: undefined };
  if (tracking.kind !== "process")
    return {
      state: tracking.kind,
      pid: undefined,
      ...(tracking.kind === "starting" ? { launchId: tracking.launchId } : {}),
    };
  const { record } = tracking;
  const state: PidState = isAlive(record.pid) ? "running" : "stale";
  if (record.launchId === undefined) return { state, pid: record.pid };
  return {
    state,
    pid: record.pid,
    launchId: record.launchId,
    ...(record.nativeAppRuntime ? { nativeAppRuntime: true } : {}),
  };
}

// ── Runtime-state confidentiality manifest (Issue #1321) ──────────────────────
//
// `keiko repair` and `keiko uninstall --state` must reason about EVERY Keiko-owned
// sensitive artifact under the state directory, not only the three lifecycle/launcher
// files above. Rather than a blanket recursive chmod/delete of arbitrary content under
// `.keiko` (which could touch a customer file that merely happens to live there), this
// manifest is an explicit allowlist describing the on-disk layout each Keiko store
// writes:
//
//   <stateDir>/
//     ui.pid, ui.log, ui.shutdown           lifecycle.ts
//     ui.starting, ui.browser-open          ui-startup-progress.ts, state-paths.ts (start records)
//     operator-capability-<port>.json       keiko-server  operator-capability.ts
//     launcher-secret-<launchId>            launcher-handoff-file.ts
//     browser-handoff/handoff-<hex>.html    keiko-security browser-handoff-page.ts (also below ui/)
//     launcher-state.json                   launcher-state.ts
//     portable-install-state.json           portable.ts
//     portable-uninstall-journal.json       uninstall-journal.ts
//     .launcher-state-*/                    launcher-state.ts atomic-save temp dirs
//     keiko-ui.db, keiko.config.json         legacy root-local UI data
//     credentials/*.vault, *.key            legacy provider credential custody
//     ui/keiko-ui.db[-wal|-shm|.corrupt.*]  keiko-server  store/paths.ts (UI_DB_FILENAME)
//     ui/keiko.config.json                   keiko-server  deps.ts (model-gateway config)
//     ui/provisioned-config.sha256          provisioned-config.ts (digest of the adopted admin config)
//     ui/credentials/provider-*.vault|*.key keiko-server  credentialVault.ts
//     ui/credentials/atlassian-*             keiko-server  atlassian credential stores
//     memory/keiko-memory.db[-wal|-shm|.*]  keiko-memory-vault paths.ts (MEMORY_DB_FILENAME)
//     local-knowledge/<ns>/capsules.db[…]   keiko-local-knowledge store-paths.ts
//     evidence/<runId>.json|.lock|…         keiko-evidence store.ts
//     evidence/tool-results/<sha>.tool-result.txt|… keiko-evidence tool-result-artifact-store.ts
//     evidence/figma/*.vault, *.key         keiko-server  figmaTokenStore.ts (sealed Figma PAT + keyfile)
//     evidence/qi/<runId>.qi.json|…         keiko-evidence qualityIntelligence/*
//     evidence/qi/figma-snapshots/<runId>/… keiko-evidence figmaSnapshot side files
//     editor-hot-exit/*.vault, *.key        keiko-server  editor/hotExitStore.ts
//     updates/runtime-state.json            keiko-server  update-local-state.ts
//     updates/update-audit.jsonl            keiko-server  update-local-state.ts
//     updates/snapshots/<id>/manifest.json  keiko-server  update-local-state.ts
//     logs/activity-*.jsonl segments, pin-*.json keiko-activity-log  server-log.ts
//     logs/server.log, server-<date>.log      legacy Activity Log files (read-only, aged out)
//
// The sealed `*.vault` ciphertext and its `*.key` keyfile (the env/keychain-tier fallback,
// ADR-0046) are the most confidentiality-critical artifacts here, so they are first-class
// manifest entries rather than incidental files.
//
// The filenames are duplicated here ON PURPOSE: keiko-cli is a leaf consumer and must
// not take a package-graph edge onto keiko-local-knowledge / keiko-evidence internals
// just to learn a constant. Each descriptor cites its source of truth so drift stays
// auditable. The walker classifies entries WITHOUT mutating anything — `repair` chmods
// and `uninstall` unlinks, but only entries this allowlist recognizes as Keiko-owned;
// every unrecognized entry is reported as `retained` and left in place.

// POSIX modes Keiko enforces on its own runtime state: private directories and private
// files. NTFS has no equivalent; callers no-op on win32 and emit a diagnostic instead.
export const RUNTIME_STATE_DIR_MODE = 0o700;
export const RUNTIME_STATE_FILE_MODE = 0o600;

const UI_DB_FILENAME = "keiko-ui.db"; // keiko-server/src/store/paths.ts
const MEMORY_DB_FILENAME = "keiko-memory.db"; // keiko-memory-vault/src/paths.ts
const CAPSULES_DB_FILENAME = "capsules.db"; // keiko-local-knowledge/src/store-paths.ts
export const GATEWAY_CONFIG_FILENAME = "keiko.config.json"; // keiko-server/src/deps.ts
// The SHA-256 of the administrator-provisioned config last adopted here (provisioned-config.ts).
export const PROVISIONED_CONFIG_MARKER_FILENAME = "provisioned-config.sha256";
const CREDENTIALS_SUBDIR = "credentials"; // keiko-server/src/credentialVault.ts (CREDENTIALS_SUBDIR)
const MEMORY_SUBDIR = "memory"; // keiko-memory-vault/src/paths.ts (MEMORY_DIR_NAME)
const LOCAL_KNOWLEDGE_SUBDIR = "local-knowledge"; // keiko-local-knowledge store-paths.ts (SUBSYSTEM_DIR)
const EVIDENCE_SUBDIR = "evidence"; // keiko-evidence/src/store.ts (DEFAULT_EVIDENCE_DIR)
const LOGS_SUBDIR = "logs"; // keiko-activity-log/src/server-log.ts (createFileServerLogSink)
const TOOL_RESULTS_SUBDIR = "tool-results"; // keiko-evidence/src/tool-result-artifact-store.ts
const UPDATE_SUBDIR = "updates"; // keiko-server/src/update-local-state.ts (UPDATE_DIR)
const FIGMA_VAULT_SUBDIR = "figma"; // keiko-server figmaTokenStore.ts (Figma PAT vault dir, under evidence)
const QI_SUBDIR = "qi"; // keiko-evidence/src/qualityIntelligence/store.ts (QI_SUBDIR)
const FIGMA_SNAPSHOTS_SUBDIR = "figma-snapshots"; // keiko-evidence figmaSnapshot/store.ts (SIDE_FILE_SUBDIR)
const QI_RETENTION_AUDIT_FILE = "retention-deletion-audit.jsonl"; // keiko-evidence qualityIntelligence/deletionAuditStore.ts
const EDITOR_HOT_EXIT_SUBDIR = "editor-hot-exit"; // keiko-server/src/editor/hotExitStore.ts (HOT_EXIT_SUBDIR)

const PROVIDER_CREDENTIALS_VAULT = "provider-credentials.vault"; // keiko-server/src/credentialVault.ts
const PROVIDER_CREDENTIALS_KEYFILE = "provider-credentials-vault.key"; // keiko-server/src/credentialVault.ts
const FIGMA_TOKEN_VAULT = "figma-token.vault"; // keiko-server figmaTokenStore.ts
const FIGMA_TOKEN_KEYFILE = "figma-vault.key"; // keiko-server figmaTokenStore.ts
const EDITOR_HOT_EXIT_VAULT = "snapshots.vault"; // keiko-server/src/editor/hotExitStore.ts
const EDITOR_HOT_EXIT_KEYFILE = "editor-hot-exit-vault.key"; // keiko-server/src/editor/hotExitStore.ts

const EVIDENCE_MANIFEST_SUFFIX = ".json"; // keiko-evidence/src/store.ts
const EVIDENCE_LOCK_SUFFIX = ".lock"; // keiko-evidence/src/store.ts
const TOOL_RESULT_ARTIFACT_SUFFIX = ".tool-result.txt"; // keiko-evidence tool-result-artifact-store.ts
const PRODUCER_TEMP_SUFFIX = ".tmp"; // atomic-save temp files (`<target>.<random>.tmp`)
const PRODUCER_TEMP_TOKEN = /^[A-Za-z0-9._-]{8,}$/u;
const SECRET_VAULT_TEMP_FILE = /^\.secret-vault\.[1-9]\d*\.[0-9a-f]{16}\.tmp$/u;
const QI_OWNED_SUFFIXES = [
  ".qi.json", // keiko-evidence/src/qualityIntelligence/store.ts
  ".candidates.json", // keiko-evidence/src/qualityIntelligence/candidatesArtifact.ts
  ".review.json", // keiko-server/src/qualityIntelligence/reviewStore.ts
  ".figma-codegen.json", // keiko-server/src/qualityIntelligence/retentionRoutes.ts
  ".figma-audit.json", // keiko-server/src/qualityIntelligence/retentionRoutes.ts
  ".figma-consent.json", // keiko-server/src/qualityIntelligence/retentionRoutes.ts
  ".figma-snapshot.json", // keiko-evidence/src/qualityIntelligence/figmaSnapshot/store.ts
  ".figma-snapshot.management.json", // keiko-evidence/src/qualityIntelligence/figmaSnapshot/store.ts
] as const;

export type RuntimeStateCategory =
  | "lifecycle"
  | "launcher"
  | "ui-database"
  | "gateway-config"
  | "credential-vault"
  | "editor-hot-exit"
  | "memory-vault"
  | "local-knowledge"
  | "evidence"
  | "quality-intelligence"
  | "update-recovery"
  | "activity-log"
  | "support-incident"
  | "support-report";

// A SQLite store file plus its exact WAL/SHM sidecars and `.corrupt.<ts>` quarantine copies
// — and ONLY those. Matching is exact-name or a known dotted suffix, never a bare `${base}-`
// or `${base}.` prefix, so a customer file such as `keiko-ui.db.backup` or `keiko-ui.db-old`
// is left as an unrecognized entry and is never chmod-ed or deleted.
//   `<base>`                                   the live database
//   `<base>-wal`, `<base>-shm`                 WAL/SHM sidecars
//   `<base>.owner`, `<base>.owner-journal`     the running Keiko's hold (keiko-server data-folder-hold.ts)
//   `<base>-wal.corrupt.<ts>`, `-shm.corrupt`  quarantined sidecars (keiko-memory-vault db.ts)
//   `<base>.corrupt.<ts>`                      quarantined database (keiko-server store/db.ts)
function isSqliteFamily(base: string, name: string): boolean {
  return (
    name === base ||
    name === `${base}-wal` ||
    name === `${base}-shm` ||
    name === `${base}.owner` ||
    name === `${base}.owner-journal` ||
    name.startsWith(`${base}-wal.corrupt.`) ||
    name.startsWith(`${base}-shm.corrupt.`) ||
    name.startsWith(`${base}.corrupt.`)
  );
}

// Evidence and Quality-Intelligence records are run-id-derived artifacts, never arbitrary
// suffix matches. Matching by the producer suffix vocabulary prevents a customer lookalike
// such as `manual export.json` or `backup.key` from being chmod-ed or deleted.
function isValidRunId(value: string): boolean {
  if (value.length === 0) return false;
  try {
    assertValidRunId(value);
    return true;
  } catch {
    return false;
  }
}

function hasRunIdSuffix(name: string, suffix: string): boolean {
  if (!name.endsWith(suffix)) return false;
  return isValidRunId(name.slice(0, -suffix.length));
}

function hasRunIdProducerTempSuffix(name: string, suffix: string): boolean {
  if (!name.endsWith(PRODUCER_TEMP_SUFFIX)) return false;
  const withoutTmp = name.slice(0, -PRODUCER_TEMP_SUFFIX.length);
  const marker = `${suffix}.`;
  const markerIndex = withoutTmp.lastIndexOf(marker);
  if (markerIndex < 0) return false;
  const runId = withoutTmp.slice(0, markerIndex);
  const token = withoutTmp.slice(runId.length + marker.length);
  return PRODUCER_TEMP_TOKEN.test(token) && isValidRunId(runId);
}

function hasRunIdArtifactSuffix(name: string, suffix: string): boolean {
  return hasRunIdSuffix(name, suffix) || hasRunIdProducerTempSuffix(name, suffix);
}

function isEvidenceRecord(name: string): boolean {
  return (
    hasRunIdArtifactSuffix(name, EVIDENCE_MANIFEST_SUFFIX) ||
    hasRunIdArtifactSuffix(name, EVIDENCE_LOCK_SUFFIX)
  );
}

function isSha256Hex(value: string): boolean {
  if (value.length !== 64) return false;
  for (let i = 0; i < value.length; i += 1) {
    // `i` is always a valid index (bounded by the loop condition above), so
    // `codePointAt` always resolves to a code point here.
    const code = value.codePointAt(i) ?? -1;
    const isDigit = code >= 48 && code <= 57;
    const isLowerHex = code >= 97 && code <= 102;
    if (!isDigit && !isLowerHex) return false;
  }
  return true;
}

function hasSha256ArtifactSuffix(name: string, suffix: string): boolean {
  if (!name.endsWith(suffix)) return false;
  return isSha256Hex(name.slice(0, -suffix.length));
}

function hasSha256ProducerTempSuffix(name: string, suffix: string): boolean {
  if (!name.endsWith(PRODUCER_TEMP_SUFFIX)) return false;
  const withoutTmp = name.slice(0, -PRODUCER_TEMP_SUFFIX.length);
  const marker = `${suffix}.`;
  const markerIndex = withoutTmp.lastIndexOf(marker);
  if (markerIndex < 0) return false;
  const artifactId = withoutTmp.slice(0, markerIndex);
  const token = withoutTmp.slice(artifactId.length + marker.length);
  return PRODUCER_TEMP_TOKEN.test(token) && isSha256Hex(artifactId);
}

function isToolResultArtifact(name: string): boolean {
  return (
    hasSha256ArtifactSuffix(name, TOOL_RESULT_ARTIFACT_SUFFIX) ||
    hasSha256ProducerTempSuffix(name, TOOL_RESULT_ARTIFACT_SUFFIX)
  );
}

function isQiRecord(name: string): boolean {
  return (
    name === QI_RETENTION_AUDIT_FILE ||
    QI_OWNED_SUFFIXES.some((suffix) => hasRunIdArtifactSuffix(name, suffix))
  );
}

// Sealed credential material: the AES-256-GCM `*.vault` ciphertext and the `*.key` keyfile
// (the env/keychain-tier fallback). Both must stay owner-only (ADR-0046).
function isProviderCredentialVaultFile(name: string): boolean {
  return (
    name === PROVIDER_CREDENTIALS_VAULT ||
    name === PROVIDER_CREDENTIALS_KEYFILE ||
    ATLASSIAN_CREDENTIAL_ARTIFACT_SET.has(name) ||
    SECRET_VAULT_TEMP_FILE.test(name)
  );
}

function isFigmaVaultFile(name: string): boolean {
  return name === FIGMA_TOKEN_VAULT || name === FIGMA_TOKEN_KEYFILE;
}

function isEditorHotExitVaultFile(name: string): boolean {
  return (
    name === EDITOR_HOT_EXIT_VAULT ||
    name === EDITOR_HOT_EXIT_KEYFILE ||
    SECRET_VAULT_TEMP_FILE.test(name)
  );
}

// The Activity Log directory's closed grammar is a shared contract (keiko-contracts
// `activity-log-files.ts`), not a duplicated constant: segments, retention-pin records, and the
// legacy server.log / server-<date>.log files the store reads and ages out.
function isServerLogFile(name: string): boolean {
  return isActivityLogOwnedFileName(name);
}

function dirHasSqliteFamilyArtifact(absDir: string, base: string): boolean {
  try {
    return readdirSync(absDir).some((name) => isSqliteFamily(base, name));
  } catch {
    return false;
  }
}

const NO_CHILD = (): OwnedSubtree | undefined => undefined;
const OWNS_NO_FILE = (): boolean => false;

// A Keiko-owned subtree under the state directory.
//   * `whole` subtrees are leaf areas only Keiko ever writes (the figma-snapshot side-file
//     tree, launcher atomic-save temp dirs): every descendant file/dir is owned.
//   * classified subtrees own the direct files matched by `ownsFile` and recurse into the
//     child directory returned by `childSubtree`; everything else is `retained`.
interface OwnedSubtree {
  readonly category: RuntimeStateCategory;
  readonly whole: boolean;
  readonly ownsFile: (name: string) => boolean;
  readonly childSubtree: (name: string, absPath: string) => OwnedSubtree | undefined;
  /** Own the container only after its recognized children can all be removed. */
  readonly onlyWhenEmpty?: true;
}

const figmaSnapshotRunSubtree: OwnedSubtree = {
  category: "quality-intelligence",
  whole: true,
  ownsFile: OWNS_NO_FILE,
  childSubtree: NO_CHILD,
};

const figmaSnapshotsSubtree: OwnedSubtree = {
  category: "quality-intelligence",
  whole: false,
  ownsFile: OWNS_NO_FILE,
  childSubtree: (name) => (isValidRunId(name) ? figmaSnapshotRunSubtree : undefined),
};

const qiSubtree: OwnedSubtree = {
  category: "quality-intelligence",
  whole: false,
  ownsFile: isQiRecord,
  childSubtree: (name) => (name === FIGMA_SNAPSHOTS_SUBDIR ? figmaSnapshotsSubtree : undefined),
};

// `evidence/figma/` holds the sealed Figma PAT vault + keyfile (figmaTokenStore.ts).
const figmaVaultSubtree: OwnedSubtree = {
  category: "credential-vault",
  whole: false,
  ownsFile: isFigmaVaultFile,
  childSubtree: NO_CHILD,
};

const toolResultsSubtree: OwnedSubtree = {
  category: "evidence",
  whole: false,
  ownsFile: isToolResultArtifact,
  childSubtree: NO_CHILD,
};

const evidenceGuardsSubtree: OwnedSubtree = {
  category: "evidence",
  whole: false,
  ownsFile: (name): boolean => name === ".manifest-reclaim.sqlite",
  childSubtree: NO_CHILD,
};

const privateEvidenceSubtree: OwnedSubtree = {
  category: "evidence",
  whole: false,
  ownsFile: (): boolean => false,
  childSubtree: (name) => (name === "guards" ? evidenceGuardsSubtree : undefined),
};

function memoryAuditDaySubtree(day: string): OwnedSubtree | undefined {
  if (!isMemoryAuditDayId(day)) return undefined;
  return {
    category: "evidence",
    whole: false,
    ownsFile: (name) => isMemoryAuditScopeFile(name, day),
    childSubtree: (name) => (name === ".keiko" ? privateEvidenceSubtree : undefined),
  };
}

const memoryAuditSubtree: OwnedSubtree = {
  category: "evidence",
  whole: false,
  ownsFile: (): boolean => false,
  childSubtree: memoryAuditDaySubtree,
};

function evidenceChildSubtree(name: string): OwnedSubtree | undefined {
  if (name === MEMORY_AUDIT_NAMESPACE) return memoryAuditSubtree;
  if (name === ".keiko") return privateEvidenceSubtree;
  if (name === QI_SUBDIR) return qiSubtree;
  if (name === FIGMA_VAULT_SUBDIR) return figmaVaultSubtree;
  if (name === TOOL_RESULTS_SUBDIR) return toolResultsSubtree;
  return undefined;
}

const evidenceSubtree: OwnedSubtree = {
  category: "evidence",
  whole: false,
  ownsFile: isEvidenceRecord,
  childSubtree: evidenceChildSubtree,
};

// `credentials/` holds the sealed provider-credential vault + keyfile (credentialVault.ts).
const credentialsSubtree: OwnedSubtree = {
  category: "credential-vault",
  whole: false,
  ownsFile: isProviderCredentialVaultFile,
  childSubtree: NO_CHILD,
};

// #4673: the one-shot browser handoff pages (ADR-0141). The CLI writes them below the state
// directory, the BFF below its UI data directory; a launcher or UI process that ends before its page
// timer leaves them behind. Only the writer's exact page names are owned, so an operator file or
// link placed there is retained, never removed.
const browserHandoffSubtree: OwnedSubtree = {
  category: "lifecycle",
  whole: false,
  ownsFile: isBrowserHandoffPageName,
  childSubtree: NO_CHILD,
};

const TASK_WORKSPACES_SUBDIR = "task-workspaces"; // keiko-server/src/deps.ts (resolveManagedWorktreeRoot)
const CODING_RUNTIME_SUBDIR = "coding-runtime"; // keiko-server/src/coding-runtime/productionOpenCodeActivation.ts
const SECURE_READ_SUBDIR = "secure-read";

// The BFF creates this root at boot. Its worktrees can hold a person's project changes,
// so only the empty container may be removed.
const emptyUiRuntimeSubtree: OwnedSubtree = {
  category: "ui-database",
  whole: false,
  ownsFile: OWNS_NO_FILE,
  childSubtree: NO_CHILD,
  onlyWhenEmpty: true,
};

const codingRuntimeSubtree: OwnedSubtree = {
  ...emptyUiRuntimeSubtree,
  childSubtree: (name) => (name === SECURE_READ_SUBDIR ? emptyUiRuntimeSubtree : undefined),
};

const GIT_LOCK_RECORDS_SUBDIR = "git-locks"; // keiko-server/src/deps.ts (keepGitLockRecordsIn)
// One empty file per Git lock Keiko holds, named by a random id (keiko-workspace/src/gitAbandonedLock.ts).
const GIT_LOCK_RECORD = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const gitLockRecordsSubtree: OwnedSubtree = {
  category: "lifecycle",
  whole: false,
  ownsFile: (name) => GIT_LOCK_RECORD.test(name),
  childSubtree: NO_CHILD,
};

const uiDataSubtree: OwnedSubtree = {
  category: "ui-database",
  whole: false,
  ownsFile: (name) =>
    name === GATEWAY_CONFIG_FILENAME ||
    name === PROVISIONED_CONFIG_MARKER_FILENAME ||
    isSqliteFamily(UI_DB_FILENAME, name),
  childSubtree: (name) => {
    if (name === CREDENTIALS_SUBDIR) return credentialsSubtree;
    if (name === TASK_WORKSPACES_SUBDIR) return emptyUiRuntimeSubtree;
    if (name === CODING_RUNTIME_SUBDIR) return codingRuntimeSubtree;
    if (name === GIT_LOCK_RECORDS_SUBDIR) return gitLockRecordsSubtree;
    return name === BROWSER_HANDOFF_DIRECTORY_NAME ? browserHandoffSubtree : undefined;
  },
};

const editorHotExitSubtree: OwnedSubtree = {
  category: "editor-hot-exit",
  whole: false,
  ownsFile: isEditorHotExitVaultFile,
  childSubtree: NO_CHILD,
};

const MEMORY_KEY_FILE = "vault.key"; // keiko-memory-vault/src/cipher.ts (KEYFILE_NAME)
export const MEMORY_KEY_RELATIVE_PATH = `${MEMORY_SUBDIR}/${MEMORY_KEY_FILE}`;
const memorySubtree: OwnedSubtree = {
  category: "memory-vault",
  whole: false,
  ownsFile: (name) => name === MEMORY_KEY_FILE || isSqliteFamily(MEMORY_DB_FILENAME, name),
  childSubtree: NO_CHILD,
};

const knowledgeNamespaceSubtree: OwnedSubtree = {
  category: "local-knowledge",
  whole: false,
  ownsFile: (name) => isSqliteFamily(CAPSULES_DB_FILENAME, name),
  childSubtree: NO_CHILD,
};

// `local-knowledge/` holds one directory per namespace; each namespace directory is a
// Keiko-owned store root (`local-knowledge/<ns>/capsules.db`).
const localKnowledgeSubtree: OwnedSubtree = {
  category: "local-knowledge",
  whole: false,
  ownsFile: OWNS_NO_FILE,
  childSubtree: (_name, absPath) =>
    dirHasSqliteFamilyArtifact(absPath, CAPSULES_DB_FILENAME)
      ? knowledgeNamespaceSubtree
      : undefined,
};

const launcherTmpSubtree: OwnedSubtree = {
  category: "launcher",
  whole: true,
  ownsFile: OWNS_NO_FILE,
  childSubtree: NO_CHILD,
};

const updateSubtree: OwnedSubtree = {
  category: "update-recovery",
  whole: true,
  ownsFile: OWNS_NO_FILE,
  childSubtree: NO_CHILD,
};

// `logs/` owns the Activity Log's segments, retention-pin records, and legacy `server.log` /
// `server-<date>.log` files. Classified rather than `whole`: an operator file dropped into
// `logs/`, or an unexpected nested directory, must be retained rather than claimed by
// `repair`/`uninstall` — a `whole` subtree here would let anything placed under `logs/` get
// chmod'd or removed as if Keiko had written it (#2902 PR review).
// `support-incidents/` holds the local SupportIncident candidates (#3533). Its closed file grammar is
// the contract's (`incident-<32 hex>.json`), so an operator file dropped there stays foreign.
const supportIncidentsSubtree: OwnedSubtree = {
  category: "support-incident",
  whole: false,
  ownsFile: (name) => parseSupportIncidentFileName(name) !== undefined,
  childSubtree: NO_CHILD,
};

// `support-reports/` is the default destination of `keiko support export` (#3534). Only the closed
// `keiko-support-v<schema>-<12 hex>-<UTC date>.json` names and the private stage copy of an
// interrupted publication are Keiko's; an operator file placed there stays foreign, so
// `uninstall` never removes what Keiko did not write.
const supportReportsSubtree: OwnedSubtree = {
  category: "support-report",
  whole: false,
  ownsFile: (name) => isSupportReportFileName(name) || isSafeArtifactStageFileName(name),
  childSubtree: NO_CHILD,
};

const logsSubtree: OwnedSubtree = {
  category: "activity-log",
  whole: false,
  ownsFile: isServerLogFile,
  childSubtree: NO_CHILD,
};

// `activity-log-manifests/` holds the derived, rebuildable per-segment manifests of the Activity Log
// (#3531). Classified, never `whole`: only the closed `manifest-<segmentId>.json` grammar is owned,
// so an operator file or directory placed there is retained, never narrowed or deleted.
const activityLogManifestsSubtree: OwnedSubtree = {
  category: "activity-log",
  whole: false,
  ownsFile: isSegmentManifestFileName,
  childSubtree: NO_CHILD,
};

// `ui.starting` and `ui.browser-open` are the start's own short-lived records. A normal start
// removes them; a UI process that was ended while it started (a tree kill on Windows) leaves them
// behind, and an uninstall that kept them would call Keiko's own file "not a recognized Keiko
// artifact" and leave the state directory standing (#4358).
const LIFECYCLE_STATE_FILES: ReadonlySet<string> = new Set(LIFECYCLE_FILE_NAMES);
const LAUNCHER_STATE_FILES: ReadonlySet<string> = new Set(LAUNCHER_FILE_NAMES);

function topLevelFileCategory(name: string): RuntimeStateCategory | undefined {
  // The UI's per-port operator capability (#4673) is a lifecycle record too: an ungraceful exit
  // leaves it behind, and repair and uninstall must recognize it as Keiko's own. The staging file
  // of a publication interrupted before its rename lives in its own directory (see below). So is
  // the launch's pairing-secret file, which an interrupted launch leaves behind.
  if (
    LIFECYCLE_STATE_FILES.has(name) ||
    isLaunchOrderArtifact(name) ||
    isOperatorCapabilityFileName(name) ||
    isLauncherSecretFileName(name)
  ) {
    return "lifecycle";
  }
  if (LAUNCHER_STATE_FILES.has(name)) return "launcher";
  if (name === GATEWAY_CONFIG_FILENAME) return "gateway-config";
  if (isSqliteFamily(UI_DB_FILENAME, name)) return "ui-database";
  return undefined;
}

// A direct name->subtree map rather than a chain of `if (name === X) return Y` — the chain was
// already at the cyclomatic-complexity ceiling before `logs/` (#2902); adding a ninth top-level
// child directory here would keep pushing straight-line lookups over that budget instead of
// growing this data table by one row.
// #4673: an operator capability publication's own staging directory owns exactly the one staging
// file that publication writes, named by the directory's own stem, never a look-alike or another
// publication's valid name.
function operatorCapabilityStagingSubtree(expectedFile: string): OwnedSubtree {
  return {
    category: "lifecycle",
    whole: false,
    ownsFile: (name) => name === expectedFile,
    childSubtree: NO_CHILD,
  };
}

const TOP_LEVEL_CHILD_SUBTREES: ReadonlyMap<string, OwnedSubtree> = new Map([
  [DEFAULT_UI_STATE_SUBDIR, uiDataSubtree],
  [CREDENTIALS_SUBDIR, credentialsSubtree],
  [MEMORY_SUBDIR, memorySubtree],
  [LOCAL_KNOWLEDGE_SUBDIR, localKnowledgeSubtree],
  [EVIDENCE_SUBDIR, evidenceSubtree],
  [EDITOR_HOT_EXIT_SUBDIR, editorHotExitSubtree],
  [UPDATE_SUBDIR, updateSubtree],
  [LOGS_SUBDIR, logsSubtree],
  [SUPPORT_INCIDENT_DIRECTORY_NAME, supportIncidentsSubtree],
  [SUPPORT_REPORT_DIRECTORY_NAME, supportReportsSubtree],
  [ACTIVITY_LOG_MANIFEST_DIRECTORY_NAME, activityLogManifestsSubtree],
  [BROWSER_HANDOFF_DIRECTORY_NAME, browserHandoffSubtree],
  [GIT_LOCK_RECORDS_SUBDIR, gitLockRecordsSubtree],
]);

function topLevelChildSubtree(name: string, absPath: string): OwnedSubtree | undefined {
  const direct = TOP_LEVEL_CHILD_SUBTREES.get(name);
  if (direct !== undefined) return direct;
  const stagingFile = operatorCapabilityStagingFileNameIn(name);
  if (stagingFile !== undefined) return operatorCapabilityStagingSubtree(stagingFile);
  if (isMkdtempOwnedDir(absPath, name, LAUNCHER_STATE_TMP_PREFIX)) return launcherTmpSubtree;
  if (isMkdtempOwnedDir(absPath, name, PORTABLE_REGISTRATION_TMP_PREFIX)) {
    return launcherTmpSubtree;
  }
  return undefined;
}

// Node's `mkdtempSync(prefix)` appends exactly six alphanumeric characters to the prefix
// (see fs.mkdtemp implementation). Match that shape strictly so a customer-created directory
// like `.portable-registration-backup` is NOT classified as launcher-owned and therefore
// erased by `keiko uninstall --state`. The prefix-only startsWith() version was flagged in a
// PR review on top of KEIKO-0333: `whole: true` on launcherTmpSubtree means every regular
// file beneath the matched entry gets removed, so a false positive here is data loss.
//
// PR-review follow-up (Codex thread 3770922333): the six-alphanum suffix reduces accidental
// matches but a customer directory that happens to fit that shape (e.g. an operator ran
// `mkdir .portable-registration-abcdef` by mistake) is still swept. Require and validate
// the writer's ownership marker file inside the directory — .keiko-owned — before classifying
// the entry as launcher-owned. saveState (launcher-state.ts) and writeRegistration
// (portable-registration.ts) drop the marker as the first act after mkdtempSync, so a real
// Keiko staging dir always has it AND a user-created dir with the same shape does not.
const MKDTEMP_SUFFIX_PATTERN = /^[A-Za-z0-9]{6}$/u;
export const STAGING_OWNERSHIP_MARKER = ".keiko-owned";

function isMkdtempOwnedDir(absPath: string, name: string, prefix: string): boolean {
  if (!isMkdtempSuffix(name, prefix)) return false;
  return existsSync(join(absPath, STAGING_OWNERSHIP_MARKER));
}

function isMkdtempSuffix(name: string, prefix: string): boolean {
  if (!name.startsWith(prefix)) return false;
  const suffix = name.slice(prefix.length);
  return MKDTEMP_SUFFIX_PATTERN.test(suffix);
}

// A Keiko-owned file or directory the manifest recognizes under the state directory.
export interface RuntimeStateNode {
  readonly relPath: string; // POSIX-style path relative to the state directory
  readonly absPath: string;
  readonly category: RuntimeStateCategory;
}

// An entry the manifest does NOT remove or chmod: a customer file (`reason: "unknown"`),
// a symlink that is never followed, or an owned-looking hardlink whose chmod/unlink could
// affect another path outside `.keiko`. `owned` is true when the entry sits in a slot the
// manifest WOULD own (e.g. a `keiko-ui.db` symlink); repair flags those as an action item.
// All retained entries keep their containing directory from being removed.
export interface RetainedNode {
  readonly relPath: string;
  readonly absPath: string;
  // "database-key" is Keiko's key kept for what stays in the memory folder; repair narrows it.
  readonly reason: "unknown" | "symlink" | "hardlink" | "database-key";
  readonly owned: boolean;
}

export interface RuntimeStateScan {
  readonly root: StateRootInspection;
  readonly present: boolean;
  readonly files: readonly RuntimeStateNode[]; // owned files
  readonly directories: readonly RuntimeStateNode[]; // owned directories, shallowest first
  readonly retained: readonly RetainedNode[]; // unrecognized entries + refused symlinks, any depth
}

export type StateRootStatus = "absent" | "directory" | "symlink" | "not-directory";

export interface StateRootInspection {
  readonly status: StateRootStatus;
  readonly absPath: string;
}

export function inspectStateRoot(stateDir: string): StateRootInspection {
  try {
    const stat = lstatSync(stateDir);
    if (stat.isSymbolicLink()) return { status: "symlink", absPath: stateDir };
    if (stat.isDirectory()) return { status: "directory", absPath: stateDir };
    return { status: "not-directory", absPath: stateDir };
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")
      return { status: "absent", absPath: stateDir };
    throw error;
  }
}

type UnreadableRuntimeArtifact = (artifact: RuntimeStateNode, error: unknown) => void;

interface ScanAccumulator {
  readonly files: RuntimeStateNode[];
  readonly directories: RuntimeStateNode[];
  readonly retained: RetainedNode[];
  readonly onUnreadableArtifact: UnreadableRuntimeArtifact | undefined;
}

function childRelPath(relDir: string, name: string): string {
  return relDir === "" ? name : `${relDir}/${name}`;
}

// `"root"` models the state directory itself: its owned files come from
// `topLevelFileCategory` and its owned child directories from `topLevelChildSubtree`.
type ScanScope = OwnedSubtree | "root";

function ownedFileCategory(scope: ScanScope, name: string): RuntimeStateCategory | undefined {
  if (scope === "root") return topLevelFileCategory(name);
  if (scope.whole) return scope.category;
  return scope.ownsFile(name) ? scope.category : undefined;
}

function ownedChildSubtree(
  scope: ScanScope,
  name: string,
  absPath: string,
): OwnedSubtree | undefined {
  if (scope === "root") return topLevelChildSubtree(name, absPath);
  if (scope.whole) return scope; // a whole subtree owns all of its descendant directories
  return scope.childSubtree(name, absPath);
}

// #KEIKO-0301: a file that vanishes between readdirSync and lstatSync (a concurrent
// remove during the scan) is a race, not an error state — return undefined so the
// enclosing repair / uninstall walk skips it. Every other lstat failure propagates.
function lstatOrRaceSkip(absPath: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(absPath);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

// Keiko's marks carry names a person's own files can have, in a folder they named: only the content
// says whose they are.
const MARK_CONTENT: ReadonlyMap<string, (text: string) => boolean> = new Map([
  [STATE_ID_FILE, (text: string): boolean => STATE_ID_PATTERN.test(text.trim())],
  [STATE_IGNORE_FILE, (text: string): boolean => text === STATE_IGNORE_TEXT],
  [TRUSTED_FOLDERS_FILE, (text: string): boolean => /^(?:[0-9a-f]{64}\t".*"\n)*\n?$/u.test(text)],
]);
const MAX_MARK_BYTES = 1024 * 1024;

/** Whether the file under one of the mark names is not Keiko's. One that cannot be read is not. */
export function isForeignMark(name: string, absPath: string): boolean {
  const writtenByKeiko = MARK_CONTENT.get(name);
  if (writtenByKeiko === undefined) return false;
  try {
    if (lstatSync(absPath).size > MAX_MARK_BYTES) return true;
    return !writtenByKeiko(readFileSync(absPath, "utf8"));
  } catch {
    return true;
  }
}

function isLaunchOrderText(text: string): boolean {
  const order = parseLaunchOrder(text.trim());
  return order !== null && text === `${String(order)}\n`;
}

function isMemoryKeyfileText(text: string): boolean {
  if (text.length !== 44) return false;
  const decoded = Buffer.from(text, "base64");
  return decoded.byteLength === 32 && decoded.toString("base64") === text;
}

function runtimeArtifactValidator(
  scope: ScanScope,
  name: string,
): ((text: string) => boolean) | undefined {
  if (scope === "root" && isLaunchOrderArtifact(name)) return isLaunchOrderText;
  if (scope === memorySubtree && name === MEMORY_KEY_FILE) return isMemoryKeyfileText;
  return undefined;
}

function readRuntimeArtifactContents(
  scope: ScanScope,
  name: string,
  artifact: RuntimeStateNode,
  onUnreadableArtifact: UnreadableRuntimeArtifact | undefined,
): "recognized" | "unrecognized" | "missing" {
  const predicate = runtimeArtifactValidator(scope, name);
  if (predicate === undefined) return "recognized";
  try {
    const text = readLifecycleStateText(artifact.absPath, false);
    return text !== undefined && predicate(text) ? "recognized" : "unrecognized";
  } catch (error) {
    if (isFsCode(error, "ENOENT")) return "missing";
    if (onUnreadableArtifact === undefined) throw error;
    onUnreadableArtifact(artifact, error);
    return "unrecognized";
  }
}

function classifyFileEntry(
  relPath: string,
  absPath: string,
  name: string,
  scope: ScanScope,
  nlink: number,
  acc: ScanAccumulator,
): void {
  const foreign = scope === "root" && isForeignMark(name, absPath);
  const category = foreign ? undefined : ownedFileCategory(scope, name);
  if (category === undefined) {
    acc.retained.push({ relPath, absPath, reason: "unknown", owned: false });
    return;
  }
  if (nlink > 1) {
    acc.retained.push({ relPath, absPath, reason: "hardlink", owned: true });
    return;
  }
  const artifact = { relPath, absPath, category };
  const contents = readRuntimeArtifactContents(scope, name, artifact, acc.onUnreadableArtifact);
  if (contents === "recognized") acc.files.push(artifact);
  if (contents === "unrecognized")
    acc.retained.push({ relPath, absPath, reason: "unknown", owned: false });
}

function classifyDirectoryEntry(
  absPath: string,
  relPath: string,
  child: OwnedSubtree | undefined,
  acc: ScanAccumulator,
): void {
  if (child === undefined) {
    acc.retained.push({ relPath, absPath, reason: "unknown", owned: false });
    return;
  }
  const node = { relPath, absPath, category: child.category };
  if (child.onlyWhenEmpty) {
    const retainedBefore = acc.retained.length;
    const parentIndex = acc.directories.length;
    const read = walkOwnedDir(absPath, relPath, child, acc);
    if (read && acc.retained.length === retainedBefore) {
      acc.directories.splice(parentIndex, 0, node);
    }
    return;
  }
  acc.directories.push(node);
  walkOwnedDir(absPath, relPath, child, acc);
}

function classifyEntry(
  absDir: string,
  relDir: string,
  name: string,
  scope: ScanScope,
  acc: ScanAccumulator,
): void {
  const absPath = join(absDir, name);
  const relPath = childRelPath(relDir, name);
  const stat = lstatOrRaceSkip(absPath);
  if (stat === undefined) return;
  if (stat.isSymbolicLink()) {
    // Never follow a symlink in any position: chmod-through and delete-through a symlink can
    // escape `.keiko`. Flag it when it occupies a slot the manifest would otherwise own.
    const owned =
      ownedFileCategory(scope, name) !== undefined ||
      ownedChildSubtree(scope, name, absPath) !== undefined;
    acc.retained.push({ relPath, absPath, reason: "symlink", owned });
    return;
  }
  if (stat.isDirectory()) {
    classifyDirectoryEntry(absPath, relPath, ownedChildSubtree(scope, name, absPath), acc);
    return;
  }
  if (stat.isFile()) {
    classifyFileEntry(relPath, absPath, name, scope, Number(stat.nlink), acc);
    return;
  }
  // Sockets, FIFOs, devices: not a Keiko artifact — retain untouched.
  acc.retained.push({ relPath, absPath, reason: "unknown", owned: false });
}

function walkOwnedDir(
  absDir: string,
  relDir: string,
  scope: ScanScope,
  acc: ScanAccumulator,
): boolean {
  // PR-review follow-up on KEIKO-0301: an owned subtree that vanishes between the parent's
  // successful lstatSync and this readdirSync (a concurrent uninstall/rm) yields ENOENT for
  // the whole subtree — a race, not an error state. Skip it so the surrounding repair /
  // uninstall walk stays operable; anything else (EACCES, EIO) still propagates.
  let entries: readonly string[];
  try {
    entries = readdirSync(absDir);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
  for (const name of entries) {
    classifyEntry(absDir, relDir, name, scope, acc);
  }
  return true;
}

function retainUnconfirmedNodes(
  nodes: readonly RuntimeStateNode[],
  retained: RetainedNode[],
  isUnconfirmed: (node: RuntimeStateNode) => boolean,
): readonly RuntimeStateNode[] {
  return nodes.filter((node) => {
    if (!isUnconfirmed(node)) return true;
    retained.push({
      relPath: node.relPath,
      absPath: node.absPath,
      reason: "unknown",
      owned: false,
    });
    return false;
  });
}

function retainDatabaseKey(
  files: readonly RuntimeStateNode[],
  retained: RetainedNode[],
  keyPath: string,
): readonly RuntimeStateNode[] {
  return files.filter(({ relPath, absPath }) => {
    if (relPath !== keyPath) return true;
    retained.push({ relPath, absPath, reason: "database-key", owned: true });
    return false;
  });
}

// The paths and serializations of these artifacts are also plausible personal files. A separate
// runtime artifact must corroborate them before repair or uninstall claims them.
function corroborateRuntimeArtifacts(acc: ScanAccumulator): RuntimeStateScanParts {
  const paths = new Set(acc.files.map(({ relPath }) => relPath));
  const runtime =
    paths.has(STATE_ID_FILE) ||
    paths.has(UI_DB_FILENAME) ||
    paths.has(`${DEFAULT_UI_STATE_SUBDIR}/${UI_DB_FILENAME}`) ||
    acc.files.some(
      ({ relPath, absPath }) => relPath === "ui.pid" && readPidRecord(absPath) !== undefined,
    );
  const memory = runtime || paths.has(`${MEMORY_SUBDIR}/${MEMORY_DB_FILENAME}`);
  // A database that stays behind (a link, a second name) keeps the key that decrypts it.
  // In a folder proven to be Keiko's, anything that stays beside the database may be a person's copy
  // of it, under any name, and need this key. Without that proof, only the database itself claims it.
  const databaseRetained = acc.retained.some(
    ({ relPath, owned }) =>
      relPath.startsWith(`${MEMORY_SUBDIR}/`) &&
      (memory || (owned && isSqliteFamily(MEMORY_DB_FILENAME, basename(relPath)))),
  );
  const confirmed = retainUnconfirmedNodes(acc.files, acc.retained, ({ relPath }) =>
    isLaunchOrderArtifact(relPath)
      ? !runtime
      : relPath === MEMORY_KEY_RELATIVE_PATH && !memory && !databaseRetained,
  );
  const files = databaseRetained
    ? retainDatabaseKey(confirmed, acc.retained, MEMORY_KEY_RELATIVE_PATH)
    : confirmed;
  const codingRuntime = `${DEFAULT_UI_STATE_SUBDIR}/${CODING_RUNTIME_SUBDIR}`;
  const emptyUiPaths = new Set([
    `${DEFAULT_UI_STATE_SUBDIR}/${TASK_WORKSPACES_SUBDIR}`,
    codingRuntime,
    `${codingRuntime}/${SECURE_READ_SUBDIR}`,
  ]);
  const directories = retainUnconfirmedNodes(
    acc.directories,
    acc.retained,
    ({ relPath }) => !runtime && emptyUiPaths.has(relPath),
  );
  return { files, directories, retained: acc.retained };
}

type RuntimeStateScanParts = Pick<RuntimeStateScan, "files" | "directories" | "retained">;

// Classifies every entry under `stateDir` against the runtime-state manifest. Pure
// read-only traversal (lstat-based, never follows symlinks); the directories list is
// ordered shallowest-first so callers can reverse it to remove leaves before parents.
// A caller that can continue may report an unreadable candidate through the callback.
// Without a callback, an ownership read error aborts the scan.
export function scanRuntimeState(
  stateDir: string,
  onUnreadableArtifact?: UnreadableRuntimeArtifact,
): RuntimeStateScan {
  const root = inspectStateRoot(stateDir);
  if (root.status === "absent") {
    return { root, present: false, files: [], directories: [], retained: [] };
  }
  if (root.status !== "directory") {
    return { root, present: true, files: [], directories: [], retained: [] };
  }
  const acc: ScanAccumulator = { files: [], directories: [], retained: [], onUnreadableArtifact };
  walkOwnedDir(stateDir, "", "root", acc);
  return {
    root,
    present: true,
    ...corroborateRuntimeArtifacts(acc),
  };
}

// True when `descendant` lies inside `ancestor` (used to decide whether an owned directory
// can be removed: it can only be removed when no retained entry survives beneath it).
export function isInsidePath(ancestor: string, descendant: string): boolean {
  return descendant === ancestor || descendant.startsWith(`${ancestor}${sep}`);
}
