// A `.keiko` folder can arrive with a cloned repository or an unpacked archive. Keiko uses one found
// in the start folder only when it made it itself, when it lies in the person's own profile places,
// or when the person says so. The proof is a random id in the folder that the person's profile lists
// under the folder's path; a mark inside the folder alone could be brought along. "Made it itself"
// means the folder this check created before the command ran, never one that merely appeared.

import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import type { SecurityLogSink } from "@oscharko-dev/keiko-security";
import { atomicPublishRename } from "@oscharko-dev/keiko-security/fs-atomic-rename";
import { LauncherError, launcherFor, SHORTCUT_LOCATION_FLAG } from "./launcher-platforms.js";
import {
  assertShortcutLocation,
  decodeShortcutLocation,
  shortcutLocationForInstall,
  shortcutUiDataDir,
  type ShortcutDataFolders,
  type ShortcutInvocation,
} from "./launcher-location.js";
import { NOTHING_LAUNCHED_EXIT_CODE, PACKAGE_ACTIVATION_ENV } from "./prepared-update.js";
import { cliCommandNames, runCli, runWithDeferredSecurityLog, type CliIo } from "./runner.js";
import {
  createCliSecurityLogSink,
  createShortcutControlLogSink,
  emitStatePathRefusal,
} from "./security-log.js";
import {
  DEFAULT_STATE_DIR_NAME,
  isForeignMark,
  resolveStateDir,
  STATE_ID_FILE,
  STATE_ID_PATTERN,
  STATE_IGNORE_FILE,
  STATE_IGNORE_TEXT,
  TRUSTED_FOLDERS_FILE,
} from "./state-paths.js";

export const TRUST_FLAG = "--trust-folder";
const MAX_REGISTRY_BYTES = 1024 * 1024;

// `portable` keeps its data in the profile. Every other command is judged, a new one included.
const PROFILE_COMMANDS: ReadonlySet<string> = new Set(["portable"]);

// The commands that run code from the project they are started in. That code can write into the
// folder, so it is remembered only afterwards, and only when it holds nothing but records.
const PROJECT_CODE_COMMANDS: ReadonlySet<string> = new Set([
  "verify",
  "run",
  "gen-tests",
  "investigate",
]);

// The commands no folder is made for: they look at what is there, or remove it.
const READING_COMMANDS: ReadonlySet<string> = new Set([
  "stop",
  "status",
  "doctor",
  "audit",
  "uninstall",
  "repair",
  "init",
  "context",
  "evidence",
  "models",
]);

// The commands that run from a folder named with `--state-dir`, and keep it usable without the flag.
const SERVING_COMMANDS: ReadonlySet<string> = new Set(["start", "restart"]);

// Tells the server `start` and `restart` launch that its folder was named with `--state-dir`. The
// server itself only sees KEIKO_STATE_DIR, which is also how it gets every other folder.
export const NAMED_FOLDER_ENV = "KEIKO_STATE_DIR_NAMED";

// The commands whose parser takes `--state-dir`. Any other command uses the start folder whatever
// else is on its command line, so the flag must not spare that folder the check.
const STATE_DIR_FLAG_COMMANDS: ReadonlySet<string> = new Set([
  "start",
  "stop",
  "status",
  "restart",
  "repair",
  "uninstall",
  "audit",
  "support",
  "task-workspace",
]);

// Folders that hold records only; nothing in them decides what Keiko does.
const RECORD_FOLDERS: ReadonlySet<string> = new Set([
  "evidence",
  "logs",
  "activity-log-manifests",
  "support-reports",
  "support-incidents",
]);
const MARK_FILES: ReadonlySet<string> = new Set([STATE_ID_FILE, STATE_IGNORE_FILE]);

const TRUST_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  category: "security",
  owner: "keiko-cli",
  emitter: "state-folder-trust.emitStateFolderDecision",
  causal: "none",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["state-folder-untrusted"],
  releaseImpact: "patch",
  op: "security.state-folder.trust",
  fields: {
    decision: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["declined", "no-terminal", "linked-refused", "record-failed", "foreign-content"],
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxItems: 5,
      maxLength: 64,
    },
    frames: {
      type: "string-array",
      dataClass: "opaque-id",
      required: false,
      maxItems: 8,
      maxLength: 512,
    },
  },
  proofIds: ["security.state-folder.trust.emitted-line"],
});

const REMEMBER_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  category: "security",
  owner: "keiko-cli",
  emitter: "state-folder-trust.emitStateFolderRemembered",
  causal: "none",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["state-folder-untrusted"],
  releaseImpact: "patch",
  op: "security.state-folder.remember",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["created", "named", "answered", "flagged"],
    },
  },
  proofIds: ["security.state-folder.remember.emitted-line"],
});

export type StateFolderDecision =
  "declined" | "no-terminal" | "linked-refused" | "record-failed" | "foreign-content";

export type StateFolderReason = "created" | "named" | "answered" | "flagged";

export interface StateFolderTrustDeps {
  readonly cwd: string;
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly interactive: boolean;
  readonly ask: (question: string) => Promise<string>;
  readonly run: (
    args: readonly string[],
    io: CliIo,
    env: NodeJS.ProcessEnv,
    /** Called by a server right before it accepts its first request. */
    onServing: () => void,
    shortcut?: ShortcutInvocation,
  ) => number | Promise<number>;
}

interface Selected {
  readonly path: string;
  readonly source: "flag" | "env" | "default";
}

interface Invocation {
  readonly command: string;
  readonly folder: Selected;
  readonly accepted: boolean;
  /** Whether this is the server of a `start` or `restart` whose folder was named. */
  readonly namedForServer: boolean;
  readonly asksHelp: boolean;
  readonly makesLauncherFolder: boolean;
  readonly shortcut: ShortcutInvocation | undefined;
  readonly io: CliIo;
  readonly env: NodeJS.ProcessEnv;
  readonly deps: StateFolderTrustDeps;
}

export interface StateFolderCause {
  readonly causeChain: readonly string[];
  readonly frames: readonly string[];
}

export function emitStateFolderDecision(
  sink: SecurityLogSink | undefined,
  decision: StateFolderDecision,
  cause?: StateFolderCause,
): void {
  const errorKind = decision === "record-failed" ? "unavailable" : "unsafe-target";
  sink?.write(
    activityLogEvent(TRUST_OPERATION, { level: "warn", errorKind }, { decision, ...cause }),
  );
}

export function emitStateFolderRemembered(
  sink: SecurityLogSink | undefined,
  reason: StateFolderReason,
): void {
  sink?.write(activityLogEvent(REMEMBER_OPERATION, { level: "info" }, { reason }));
}

// The line belongs to the person's profile: the folder in question must not be written to. A profile
// that cannot take it never stops or crashes a command.
async function record(
  { deps, io }: Invocation,
  emit: (sink: SecurityLogSink | undefined) => void,
): Promise<void> {
  try {
    // Without a profile folder there is nowhere to write it that is not the folder in question.
    if (!isAbsolute(deps.home)) throw new Error("state-folder-profile-unavailable");
    await runWithDeferredSecurityLog((factory) => {
      emit(createCliSecurityLogSink(join(deps.home, DEFAULT_STATE_DIR_NAME), factory));
      return 0;
    });
  } catch {
    io.err("keiko: this could not be written to Keiko's log.\n");
  }
}

function recordDecision(invocation: Invocation, decision: StateFolderDecision): Promise<void> {
  return record(invocation, (sink) => {
    emitStateFolderDecision(sink, decision);
  });
}

// What could not be written or removed, with where it failed. Loaded only when something did.
async function recordFailure(invocation: Invocation, error: unknown): Promise<void> {
  const { causeChain, keikoStackFrames } = await import("@oscharko-dev/keiko-activity-log");
  const cause = { causeChain: causeChain(error), frames: keikoStackFrames(error) };
  await record(invocation, (sink) => {
    emitStateFolderDecision(sink, "record-failed", cause);
  });
}

function recordRemembered(invocation: Invocation, reason: StateFolderReason): Promise<void> {
  return record(invocation, (sink) => {
    emitStateFolderRemembered(sink, reason);
  });
}

function flagValue(args: readonly string[]): string | undefined {
  const at = args.lastIndexOf("--state-dir");
  return at === -1 ? undefined : args[at + 1];
}

function selectStateFolder(
  command: string,
  args: readonly string[],
  env: EnvSource,
  cwd: string,
): Selected {
  const flag = STATE_DIR_FLAG_COMMANDS.has(command) ? flagValue(args) : undefined;
  if (flag !== undefined && flag !== "") {
    return { path: resolveStateDir(cwd, env, flag), source: "flag" };
  }
  const named = env.KEIKO_STATE_DIR;
  if (named !== undefined && named !== "") return { path: resolve(cwd, named), source: "env" };
  return { path: resolve(cwd, DEFAULT_STATE_DIR_NAME), source: "default" };
}

// One spelling per folder, as the file system sees it.
function canonical(path: string, platform: NodeJS.Platform): string {
  const parent = dirname(path);
  const real = existsSync(parent) ? realpathSync.native(parent) : parent;
  const full = join(real, basename(path));
  return platform === "win32" || platform === "darwin" ? full.normalize("NFC").toLowerCase() : full;
}

// The home folder and the folder Keiko's own desktop shortcut lies in: a shortcut starts Keiko
// there without a terminal, and nothing a person downloads is laid out there.
function inOwnPlace(folder: string, deps: StateFolderTrustDeps): boolean {
  if (!isAbsolute(deps.home)) return false;
  const places = [deps.home];
  if (["linux", "darwin", "win32"].includes(deps.platform)) {
    places.push(launcherFor(deps.platform).installDirFor(deps.home));
  }
  const wanted = canonical(folder, deps.platform);
  return places.some(
    (place) => canonical(join(place, DEFAULT_STATE_DIR_NAME), deps.platform) === wanted,
  );
}

function regularFileText(path: string, maxBytes: number): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isFile() !== true || stat.size > maxBytes) return undefined;
  return readFileSync(path, "utf8");
}

function folderId(folder: string): string | undefined {
  const id = regularFileText(join(folder, STATE_ID_FILE), 128)?.trim();
  return id !== undefined && STATE_ID_PATTERN.test(id) ? id : undefined;
}

function registryPath(home: string): string {
  return join(home, DEFAULT_STATE_DIR_NAME, TRUSTED_FOLDERS_FILE);
}

// One line per folder: the id, a tab, the folder's path as a JSON string, so no path can start a
// line of its own. Nothing is returned for a list that is there and cannot be read: it lists
// nothing and is never written over.
function registryLines(home: string): readonly string[] | undefined {
  // A relative home would put the profile's list into the start folder.
  if (!isAbsolute(home)) return undefined;
  try {
    const path = registryPath(home);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined) return [];
    if (!stat.isFile() || stat.size > MAX_REGISTRY_BYTES) return undefined;
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line !== "");
  } catch {
    return undefined;
  }
}

function listedPath(folder: string, deps: StateFolderTrustDeps): string {
  return JSON.stringify(canonical(folder, deps.platform));
}

// A mark that cannot be read vouches for nothing: the folder is asked about, never a crash.
function isListed(folder: string, deps: StateFolderTrustDeps): boolean {
  try {
    const id = folderId(folder);
    if (id === undefined) return false;
    return registryLines(deps.home)?.includes(`${id}\t${listedPath(folder, deps)}`) === true;
  } catch {
    return false;
  }
}

// Always a new id: one that came with the folder is known to whoever sent it. A file of the person's
// own under that name, in a folder they named, is left alone.
function newMark(folder: string): string {
  const path = join(folder, STATE_ID_FILE);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  const occupied =
    stat !== undefined &&
    !stat.isSymbolicLink() &&
    (!stat.isFile() || isForeignMark(STATE_ID_FILE, path));
  if (occupied) {
    throw new Error("state-folder-mark-occupied");
  }
  const id = randomBytes(32).toString("hex");
  // Published whole, so no cut-off mark can exist; a link under the name is replaced, never
  // written through.
  const staged = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  writeFileSync(staged, `${id}\n`, { flag: "wx", mode: 0o600 });
  atomicPublishRename(staged, path);
  return id;
}

// Replaces the folder's line, or drops it when no new mark is asked for. The mark is written only
// once the list was read: a list that cannot be read leaves the folder's mark as it is.
function writeList(
  folder: string,
  mark: (() => string) | undefined,
  deps: StateFolderTrustDeps,
): void {
  const path = listedPath(folder, deps);
  const known = registryLines(deps.home);
  if (known === undefined) throw new Error("state-folder-list-unreadable");
  const lines = known.filter((line) => line.slice(line.indexOf("\t") + 1) !== path);
  if (mark !== undefined) lines.push(`${mark()}\t${path}`);
  const target = registryPath(deps.home);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const staged = `${target}.${randomBytes(8).toString("hex")}.tmp`;
  writeFileSync(staged, `${lines.join("\n")}\n`, { flag: "wx", mode: 0o600 });
  atomicPublishRename(staged, target);
}

// Remembers a folder. A failure is named and recorded; it never turns a command into a crash, the
// folder is only asked about again.
async function remember(invocation: Invocation): Promise<boolean> {
  const { folder, deps, io } = invocation;
  try {
    if (!isListed(folder.path, deps)) writeList(folder.path, () => newMark(folder.path), deps);
    return true;
  } catch (error) {
    io.err("keiko: this data folder could not be remembered; Keiko will ask about it again.\n");
    await recordFailure(invocation, error);
    return false;
  }
}

function printable(path: string): string {
  return path.replace(/[\p{Cc}\p{Cf}]/gu, "?");
}

// For most people the folder is their own, made by an earlier Keiko: the text says so, names when
// to say no, and never asks anyone to delete it.
function question(path: string): string {
  return [
    "keiko: This folder may hold Keiko data (settings, chats), and Keiko does not recognise it yet:",
    `  ${printable(path)}`,
    "If you used Keiko here before and have not replaced or downloaded the folder again since, it is",
    "most likely yours. If you did not expect it, for example in a downloaded repository or archive,",
    "do not use it: its settings can send your inputs and files to another server.",
    "keiko: Dieser Ordner kann Keiko-Daten enthalten (Einstellungen, Chats), und Keiko kennt ihn noch",
    "nicht. Wenn Sie Keiko hier schon benutzt und den Ordner seitdem nicht ersetzt oder neu",
    "heruntergeladen haben, ist er sehr wahrscheinlich Ihr eigener. Haben Sie diesen Ordner nicht",
    "erwartet, etwa in einem heruntergeladenen Repository oder Archiv, verwenden Sie ihn nicht: Seine",
    "Einstellungen können Eingaben und Dateien an einen anderen Server senden.",
    "",
  ].join("\n");
}

function withoutTerminal(path: string): string {
  return [
    question(path),
    "Keiko read and changed nothing. If the folder is yours, run the command once with",
    `${TRUST_FLAG}. Otherwise start Keiko in another folder.`,
    "Keiko hat nichts gelesen und nichts geändert. Wenn es Ihr Ordner ist, starten Sie den Befehl",
    `einmal mit ${TRUST_FLAG}. Sonst starten Sie Keiko in einem anderen Ordner.`,
    "",
  ].join("\n");
}

function linkedMessage(path: string): string {
  return [
    `keiko: ${printable(path)} is a link. Keiko does not use a linked data folder. Put a real`,
    "folder in its place, or remove the link.",
    "keiko: Der Datenordner ist eine Verknüpfung. Keiko verwendet keinen verknüpften",
    "Datenordner. Legen Sie einen echten Ordner an ihre Stelle oder entfernen Sie die Verknüpfung.",
    "",
  ].join("\n");
}

async function accept(invocation: Invocation, reason: StateFolderReason): Promise<true> {
  if (await remember(invocation)) await recordRemembered(invocation, reason);
  return true;
}

// A question ended with Ctrl-C or Ctrl-D was not answered with yes.
async function answerOf(deps: StateFolderTrustDeps, text: string): Promise<string> {
  try {
    return await deps.ask(text);
  } catch {
    return "";
  }
}

async function decide(invocation: Invocation): Promise<boolean> {
  const { folder, accepted, io, deps } = invocation;
  if (accepted) return accept(invocation, "flagged");
  if (!deps.interactive) {
    io.err(withoutTerminal(folder.path));
    await recordDecision(invocation, "no-terminal");
    return false;
  }
  const answer = await answerOf(deps, `${question(folder.path)}Use it? / Verwenden? [y/N] `);
  if (/^(?:y|yes|j|ja)$/iu.test(answer.trim())) return accept(invocation, "answered");
  io.err("keiko: not used; nothing was read or changed. / Nicht verwendet.\n");
  await recordDecision(invocation, "declined");
  return false;
}

// Whether the command may run at all. Only a folder found in the start folder is in question: one
// the person named is theirs to choose.
async function admitted(invocation: Invocation): Promise<boolean> {
  const { folder, io, deps } = invocation;
  if (folder.source !== "default" || inOwnPlace(folder.path, deps)) return true;
  const stat = lstatSync(folder.path, { throwIfNoEntry: false });
  if (stat === undefined) return true;
  // Judged before anything below it is looked at: a link can name a network share.
  if (stat.isSymbolicLink()) {
    io.err(linkedMessage(folder.path));
    await recordDecision(invocation, "linked-refused");
    return false;
  }
  if (!stat.isDirectory() || isListed(folder.path, deps)) return true;
  return decide(invocation);
}

function isFolder(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

// Whether the command gets a folder made for it: only the start folder's own, only where there is
// none, and not on the top folder of a drive, where Keiko keeps no data.
function makesFolder({
  command,
  folder,
  deps,
  makesLauncherFolder,
  shortcut,
}: Invocation): boolean {
  if (folder.source !== "default" || READING_COMMANDS.has(command)) return false;
  if (shortcut !== undefined || (command === "launcher" && !makesLauncherFolder)) return false;
  const startFolder = resolve(deps.cwd);
  if (dirname(startFolder) === startFolder || inOwnPlace(folder.path, deps)) return false;
  return lstatSync(folder.path, { throwIfNoEntry: false }) === undefined;
}

function writeIgnoreFile(folder: string): void {
  writeFileSync(join(folder, STATE_IGNORE_FILE), STATE_IGNORE_TEXT, { flag: "wx", mode: 0o600 });
}

// A folder that cannot be made is left to the command, which names what is wrong. One that was made
// stays the check's own, also where the ignore file could not be written into it.
function madeFolder(path: string): boolean {
  let made = false;
  try {
    mkdirSync(path, { mode: 0o700 });
    made = true;
    writeIgnoreFile(path);
  } catch {
    return made;
  }
  return made;
}

function isUnused(folder: string): boolean {
  return readdirSync(folder, { withFileTypes: true }).every(
    (entry) =>
      MARK_FILES.has(entry.name) &&
      entry.isFile() &&
      !isForeignMark(entry.name, join(folder, entry.name)),
  );
}

// Takes back a folder made for a command that put nothing into it. Only the two marks are deleted,
// and the folder only while it is then empty: whatever arrived meanwhile stays.
function takeBack(folder: string): void {
  for (const mark of MARK_FILES) rmSync(join(folder, mark), { force: true });
  rmdirSync(folder);
}

function holdsOnlyRecords(folder: string): boolean {
  return readdirSync(folder, { withFileTypes: true }).every(
    (entry) =>
      (MARK_FILES.has(entry.name) && entry.isFile()) ||
      (RECORD_FOLDERS.has(entry.name) && entry.isDirectory()),
  );
}

// What becomes of a folder made for the command, once it has ended.
async function settle(invocation: Invocation): Promise<void> {
  const { command, folder, deps, io } = invocation;
  // Gone, or replaced by something else: nothing here is Keiko's to remember or remove.
  if (!isFolder(folder.path)) return;
  if (isUnused(folder.path)) {
    takeBack(folder.path);
    if (!PROJECT_CODE_COMMANDS.has(command)) writeList(folder.path, undefined, deps);
    return;
  }
  if (!PROJECT_CODE_COMMANDS.has(command)) {
    if (isListed(folder.path, deps)) await recordRemembered(invocation, "created");
    return;
  }
  if (holdsOnlyRecords(folder.path)) {
    await accept(invocation, "created");
    return;
  }
  io.err("keiko: .keiko holds files Keiko did not write; it asks before using them.\n");
  await recordDecision(invocation, "foreign-content");
}

async function settleQuietly(invocation: Invocation): Promise<void> {
  try {
    await settle(invocation);
  } catch (error) {
    // The command has ended with its own result; a folder left unsettled is asked about.
    await recordFailure(invocation, error);
  }
}

async function runInMadeFolder(
  invocation: Invocation,
  run: () => number | Promise<number>,
): Promise<number> {
  // Remembered before the command runs, so a second command can use it meanwhile. Not where the
  // command runs the project's own code.
  if (!PROJECT_CODE_COMMANDS.has(invocation.command)) await remember(invocation);
  try {
    return await run();
  } finally {
    await settleQuietly(invocation);
  }
}

// The server lists the folder it serves itself, before it accepts a request: `start` and `restart`
// end only after the browser was opened, and a command typed meanwhile would be asked about it.
// Only a folder that a command can find by itself needs a line, never one of another name or place.
async function rememberServed(invocation: Invocation): Promise<void> {
  const { folder, deps } = invocation;
  try {
    if (!isFolder(folder.path)) return;
    if (basename(canonical(folder.path, deps.platform)) !== DEFAULT_STATE_DIR_NAME) return;
    if (inOwnPlace(folder.path, deps) || isListed(folder.path, deps)) return;
    await accept(invocation, "named");
  } catch (error) {
    // A server never ends because its folder could not be listed; the folder is asked about.
    await recordFailure(invocation, error);
  }
}

async function runServing(
  invocation: Invocation,
  run: (onServing: () => void) => number | Promise<number>,
): Promise<number> {
  let remembered: Promise<void> | undefined;
  try {
    // The line is on disk when this returns; only its log line follows later.
    return await run(() => {
      if (invocation.namedForServer) remembered = rememberServed(invocation);
    });
  } finally {
    await remembered;
  }
}

async function runAndRemember(
  invocation: Invocation,
  run: () => number | Promise<number>,
): Promise<number> {
  const { command, folder } = invocation;
  if (makesFolder(invocation) && madeFolder(folder.path)) {
    return runInMadeFolder(invocation, run);
  }
  // A command that only printed its help served nothing.
  const serves = SERVING_COMMANDS.has(command) && !invocation.asksHelp;
  if (folder.source !== "flag" || !serves) return run();
  invocation.env[NAMED_FOLDER_ENV] = "1";
  const result = await run();
  // Usually the server has listed it by now, but not one that was already running before.
  if (result === 0 && isFolder(folder.path) && !isListed(folder.path, invocation.deps)) {
    await accept(invocation, "named");
  }
  return result;
}

// Until a folder is admitted, whatever takes "the state folder" from the environment, a crash line
// included, gets the profile's folder instead. A folder the person named stays. Returns how to put
// the environment back.
function pointAtProfile(env: NodeJS.ProcessEnv, home: string): () => void {
  if (env.KEIKO_STATE_DIR !== undefined || !isAbsolute(home)) return (): void => undefined;
  const shadowed = Object.hasOwn(env, "KEIKO_STATE_DIR");
  env.KEIKO_STATE_DIR = join(home, DEFAULT_STATE_DIR_NAME);
  return (): void => {
    if (shadowed) env.KEIKO_STATE_DIR = undefined;
    else delete env.KEIKO_STATE_DIR;
  };
}

// What uses no data folder of the start folder: meta commands and unknown words, a command's help,
// the analysis of a named report file, and the commands that keep their data in the profile.
function usesNoStateFolder([command, second, ...more]: readonly string[]): boolean {
  if (command === undefined || !cliCommandNames().includes(command)) return true;
  if ((second === "--help" || second === "-h") && more.length === 0) return true;
  return PROFILE_COMMANDS.has(command) || (command === "support" && second === "analyze");
}

// A prepared update judges the new version by its first start. A folder that was not admitted says
// nothing about the version, so it must not count as a failed start of it.
function refusedCode(env: NodeJS.ProcessEnv): number {
  return env[PACKAGE_ACTIVATION_ENV] === undefined ? 1 : NOTHING_LAUNCHED_EXIT_CODE;
}

export async function runInTrustedStateFolder(
  args: readonly string[],
  io: CliIo,
  env: NodeJS.ProcessEnv,
  deps: StateFolderTrustDeps,
): Promise<number> {
  // An empty value names no folder, yet commands would take it for the start folder itself.
  if (env.KEIKO_STATE_DIR === "") delete env.KEIKO_STATE_DIR;
  const rest = args.filter((arg) => arg !== TRUST_FLAG);
  if (rest[0] === "start" && rest.includes(SHORTCUT_LOCATION_FLAG)) {
    return runInstalledShortcut(rest, io, env, deps);
  }
  if (rest[0] === "launcher" && rest[1] === "install") {
    const refusal = await preflightLauncherInstall(io, env, deps);
    if (refusal !== undefined) return refusal;
  }
  return invokeTrustedStateFolder(rest, io, env, deps, rest.length !== args.length);
}

async function preflightLauncherInstall(
  io: CliIo,
  env: NodeJS.ProcessEnv,
  deps: StateFolderTrustDeps,
): Promise<number | undefined> {
  const stateDir = resolveStateDir(deps.cwd, env);
  try {
    shortcutLocationForInstall(deps.cwd, stateDir, env, deps.home);
  } catch (error) {
    const data = { stateDir, uiDataDir: shortcutUiDataDir(env) };
    return reportShortcutFolderRefusal(error, io, env, deps.home, data);
  }
  return undefined;
}

function reportShortcutFolderRefusal(
  error: unknown,
  io: CliIo,
  env: NodeJS.ProcessEnv,
  home: string,
  data: ShortcutDataFolders | undefined,
): Promise<number> {
  io.err(
    error instanceof LauncherError
      ? `${error.message}\n`
      : "keiko launcher: the shortcut's folders could not be checked. Check access to them and try again.\n",
  );
  return runWithDeferredSecurityLog((factory) => {
    emitStatePathRefusal(
      createShortcutControlLogSink(data, home, factory),
      "runtime-artifact",
      1,
      "unavailable",
    );
    return refusedCode(env);
  });
}

function shortcutStartArguments(args: readonly string[], at: number): readonly string[] {
  const command = [...args.slice(0, at), ...args.slice(at + 2)];
  if (
    command[1] === "--open" &&
    (command.length === 2 ||
      (command.length === 4 && command[2] === "--port" && /^\d{1,5}$/u.test(command[3] ?? "")))
  )
    return command;
  throw new LauncherError(
    "SHORTCUT_ARGUMENTS_INVALID",
    "keiko start: the shortcut's arguments are invalid. Renew the shortcut from your project folder.",
  );
}

async function dispatchInstalledShortcut(
  args: readonly string[],
  io: CliIo,
  env: NodeJS.ProcessEnv,
  deps: StateFolderTrustDeps,
): Promise<number> {
  const at = args.indexOf(SHORTCUT_LOCATION_FLAG);
  let selected: ReturnType<typeof decodeShortcutLocation> | undefined;
  let command: readonly string[];
  try {
    command = shortcutStartArguments(args, at);
    selected = decodeShortcutLocation(args[at + 1]);
    assertShortcutLocation(selected, deps.home, true);
  } catch (error) {
    return reportShortcutFolderRefusal(error, io, env, deps.home, selected);
  }
  const shortcutEnv = {
    ...env,
    KEIKO_STATE_DIR: undefined,
    KEIKO_UI_DATA_DIR: selected.uiDataDir ?? undefined,
  };
  const start = selected.usesDefaultState
    ? command
    : [...command, "--state-dir", selected.stateDir];
  return invokeTrustedStateFolder(
    start,
    io,
    shortcutEnv,
    { ...deps, cwd: selected.cwd, interactive: false },
    false,
    { cwd: selected.cwd, startArgs: args.slice(1) },
  );
}

async function runInstalledShortcut(
  args: readonly string[],
  io: CliIo,
  env: NodeJS.ProcessEnv,
  deps: StateFolderTrustDeps,
): Promise<number> {
  const code = await dispatchInstalledShortcut(args, io, env, deps);
  if (code !== 0 && deps.interactive) {
    await answerOf(deps, "Press Enter to close this window. ");
  }
  return code;
}

async function invokeTrustedStateFolder(
  rest: readonly string[],
  io: CliIo,
  env: NodeJS.ProcessEnv,
  deps: StateFolderTrustDeps,
  accepted: boolean,
  shortcut?: ShortcutInvocation,
): Promise<number> {
  if (usesNoStateFolder(rest)) {
    const restore = pointAtProfile(env, deps.home);
    try {
      return await deps.run(rest, io, env, () => undefined);
    } finally {
      restore();
    }
  }
  const command = rest[0] ?? "";
  const namedForServer = command === "ui" && env[NAMED_FOLDER_ENV] !== undefined;
  // For that one server only, never for what it starts in turn.
  Reflect.deleteProperty(env, NAMED_FOLDER_ENV);
  const invocation: Invocation = {
    command,
    folder: selectStateFolder(command, rest, env, deps.cwd),
    accepted,
    namedForServer,
    asksHelp: rest.includes("--help") || rest.includes("-h"),
    makesLauncherFolder:
      rest[1] === "install" && !rest.includes("--dry-run") && !rest.includes("--explain"),
    shortcut,
    io,
    env,
    deps,
  };
  const restore = pointAtProfile(env, deps.home);
  // A refusal leaves the environment pointing at the profile: the process ends here.
  if (!(await admitted(invocation))) return refusedCode(env);
  restore();
  return runAndRemember(invocation, () =>
    runServing(invocation, (onServing) =>
      shortcut === undefined
        ? deps.run(rest, io, env, onServing)
        : deps.run(rest, io, env, onServing, shortcut),
    ),
  );
}

async function askOnTerminal(text: string): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await terminal.question(text);
  } finally {
    terminal.close();
  }
}

/** `runCli` for the program people start: the state folder is judged before any command. */
export function runCliInTrustedStateFolder(
  args: readonly string[],
  io: CliIo,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  return runInTrustedStateFolder(args, io, env, {
    cwd: process.cwd(),
    home: homedir(),
    platform: process.platform,
    interactive: process.stdin.isTTY && process.stderr.isTTY,
    ask: askOnTerminal,
    run: runCli,
  });
}
