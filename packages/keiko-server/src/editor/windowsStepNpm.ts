// ADR-0043 D21: Keiko's own copy of an installed npm for a confined Windows step. The Node.js
// installer sets the access list of its folder without an entry for application packages, and only
// an administrator may add one, so a standard user's step cannot read npm there. The person may
// open a folder of their own, so npm is copied into one, beside the run's private step Node.js.
//
// - The copy is made only after Windows refused the install folder, once per Keiko process, and
//   lives in a new folder no other process can predict; the installation is only read.
// - The expected content is kept in memory, never beside the copy. Before each step that uses it
//   the install and the copy are read in full and compared with it, so an npm update, a changed
//   copy or one Windows cleaned up is replaced first. A copy an ended process left is never
//   used, and the next process that makes one removes it.
// - No link is followed. npm's own `npmrc` may hold a registry login: only plain settings that hold
//   none are carried over. Counts and closed values on the log, never a path.

import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { WindowsStepNpmCopies } from "@oscharko-dev/keiko-contracts";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { isProcessAlive, redact } from "@oscharko-dev/keiko-security";
import { correlationIdOrUnknown } from "../correlation.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../diagnostics-log.js";

const WINDOWS_STEP_NPM_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "editor.verification.windows-step-npm",
  category: "process",
  owner: "keiko-server",
  emitter: "editor.windowsStepNpm.record",
  fields: {
    // `confirmed`: the step ran from the copy after Windows had refused it with the install folder.
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["copied", "reused", "unavailable", "confirmed"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "none",
        "missing",
        "outside-install",
        "link",
        "too-large",
        "changed",
        "folder-unsupported",
        "copy-failed",
      ],
    },
    // The supervisor names no folder with its refusal; only a step the copy cured points to one.
    refusedFolder: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["unknown", "toolchain"],
    },
    fileCount: { type: "integer", dataClass: "count", required: true },
    byteCount: { type: "integer", dataClass: "count", required: true },
    omittedSettingCount: { type: "integer", dataClass: "count", required: true },
    removedCopyCount: { type: "integer", dataClass: "count", required: true },
    // Copies no longer used that could not be removed now, a folder that cannot be listed counting
    // as one; a later Keiko process tries again.
    retainedCopyCount: { type: "integer", dataClass: "count", required: true },
    durationMs: { type: "number", dataClass: "duration", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "capability",
  failureClasses: ["runtime-confinement-unavailable"],
  proofIds: ["editor.verification.windows-step-npm.emitted-line"],
  releaseImpact: "patch",
});

const COPY_PREFIX = "keiko-step-npm-";
const COPY_NAME = /^keiko-step-npm-([1-9]\d{0,9})-[A-Za-z0-9]{6}$/u;
// npm 11 holds about 1,900 files and 12 MB. Far above that the folder is not an npm package.
const MAX_FILES = 20_000;
const MAX_BYTES = 256 * 1024 * 1024;
const READS_AT_ONCE = 16;
const REMOVAL = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const;
// One cured refusal can be a passing one: the supervisor does not say which folder it means. Two
// checks can meet the same passing one, so a cure counts only some time after the one before it.
const CURED_REFUSALS = 2;
const CURE_DISTANCE_MS = 60_000;

type Refusal =
  "missing" | "outside-install" | "link" | "too-large" | "changed" | "folder-unsupported";

class NpmCopyRefusal extends Error {
  public constructor(public readonly reason: Refusal) {
    super(`npm copy ${reason}`);
    this.name = "NpmCopyRefusal";
  }
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

// A junction named by its volume is an ordinary directory to `lstat`; its real path is elsewhere.
async function assertPlainDirectory(path: string): Promise<void> {
  const entry = await lstat(path);
  const real = await realpath(path);
  if (!entry.isDirectory() || real.toLowerCase() !== path.toLowerCase()) {
    throw new NpmCopyRefusal("link");
  }
}

// All of it has ended before a refusal is reported: nothing still writes into a copy that is then
// removed, and nothing still reads one.
async function allEnded(work: readonly Promise<void>[]): Promise<void> {
  const failed = (await Promise.allSettled(work)).find((result) => result.status === "rejected");
  if (failed !== undefined) throw failed.reason;
}

// Adds every file below `folder`, by its path relative to `root`; a link anywhere refuses the tree.
async function addPlainFiles(root: string, folder: string, files: string[]): Promise<void> {
  await assertPlainDirectory(folder);
  const folders: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) folders.push(path);
    else if (entry.isFile()) files.push(relative(root, path).split(sep).join("/"));
    else throw new NpmCopyRefusal("link");
  }
  if (files.length > MAX_FILES) throw new NpmCopyRefusal("too-large");
  await allEnded(folders.map((path) => addPlainFiles(root, path, files)));
}

type VisitFile = (path: string, bytes: Buffer) => Promise<void> | void;

async function readFiles(root: string, visit: VisitFile): Promise<void> {
  const files: string[] = [];
  await addPlainFiles(root, root, files);
  let total = 0;
  const readOne = async (path: string): Promise<void> => {
    const bytes = await readFile(join(root, path));
    total += bytes.length;
    if (total > MAX_BYTES) throw new NpmCopyRefusal("too-large");
    await visit(path, bytes);
  };
  // One group after the other, so only a few files are open and in memory at once.
  const readFrom = async (index: number): Promise<void> => {
    if (index >= files.length) return;
    await allEnded(files.slice(index, index + READS_AT_ONCE).map(readOne));
    await readFrom(index + READS_AT_ONCE);
  };
  await readFrom(0);
}

// Only a line that plainly names a setting is carried over: `prefix`, `ca[]`, `@team:registry`. That
// leaves out a login (`_auth`), every setting for one registry (`//host/path/:_authToken`), a
// comment, a quoted name and the further lines of a wrapped key.
const PLAIN_SETTING = /^\s*(?:@[\w.~-]+:)?([a-z][a-z-]*)(?:\[\])?\s*(?:=(.*))?$/u;
const LOGIN_SETTING = /(?:auth|password|token|secret|^username|^email|^cert|^key|^otp)$/u;
const SECTION = /^\s*\[/u;

// The address of a registry or proxy, by its shape: a host, a port and a path, never a person. A
// value with `@` is left out as a whole, unless another setting names a Windows path or a scope (`@team`).
const WINDOWS_PATH = /^["']?(?:[A-Za-z]:[\\/]|\\\\)[^:]*$/u;
const SCOPE = /^["']?@[\w.-]+["']?$/u;
const ADDRESS_SETTING = /^(?!no).*(?:registry|proxy)$/u;
const QUOTED = /^(["'])(.*)\1$/u;
const ADDRESS_SCHEME = /^(?:https?|socks\d?[ah]?):\/\//iu;
const HOST_PORT_PATH = /^(?:[\p{L}\p{N}_.${}-]*|\[[\da-f:]+\])(?::\d+)?(?:\/[^\s"'\\]*)?$/iu;

function isPlainAddress(value: string): boolean {
  const address = value.replace(QUOTED, "$2").replace(ADDRESS_SCHEME, "");
  return !address.includes("@") && HOST_PORT_PATH.test(address);
}

function holdsLogin(name: string, value: string): boolean {
  if (LOGIN_SETTING.test(name)) return true;
  if (ADDRESS_SETTING.test(name)) return !isPlainAddress(value);
  return value.includes("@") && !WINDOWS_PATH.test(value) && !SCOPE.test(value);
}

// The line without a comment behind its value, or nothing when it is no plain setting or holds a
// login. Where `;` or `#` may belong to the value (no space before it, a quote or an escape), the
// line is left out: what npm reads as a comment there can be the rest of a password.
function plainSetting(line: string): string | undefined {
  const comment = line.search(/[;#]/u);
  const setting = comment === -1 ? line : line.slice(0, comment);
  if (comment !== -1 && !/^[^"'`]*\s$/u.test(setting)) return undefined;
  const [, name, value = ""] = PLAIN_SETTING.exec(setting) ?? [];
  if (name === undefined || holdsLogin(name, value.trim())) return undefined;
  return redact(setting) === setting ? setting.trimEnd() : undefined;
}

/** npm's built-in settings without any that hold or lead to a login, and how many were left out. */
export function npmSettingsWithoutLogin(text: string): {
  readonly text: string;
  readonly omitted: number;
} {
  const lines = text.split(/\r\n|\n|\r/u);
  // npm reads no setting inside a section, so what follows one is left out with it.
  const section = lines.findIndex((line) => SECTION.test(line));
  const kept = lines.flatMap((line, index) => {
    if (line.trim() === "") return [line];
    const setting = section !== -1 && index >= section ? undefined : plainSetting(line);
    return setting === undefined ? [] : [setting];
  });
  return { text: kept.join("\n"), omitted: lines.length - kept.length };
}

const NPM_PACKAGE = "node_modules/npm";
const LAUNCHER = /^bin\/(np[mx](?:\.cmd|\.ps1)?)$/u;

/** The files of the copy: relative path and content digest. */
type Content = ReadonlyMap<string, string>;

interface NpmSource {
  readonly content: Content;
  readonly fileCount: number;
  readonly byteCount: number;
  readonly omittedSettingCount: number;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// Reads the installed npm package and hands on each file of the copy. The copy is laid out as an
// install folder is: the package, and its launchers beside `node_modules`. They find no `node.exe`
// there and use the step Node.js from `PATH`. The launchers beside the installed `npm.cmd` are not
// taken: Corepack may have put its own in their place.
async function readInstalledNpm(source: string, write?: VisitFile): Promise<NpmSource> {
  const content = new Map<string, string>();
  let byteCount = 0;
  let omittedSettingCount = 0;
  const add = async (path: string, bytes: Buffer): Promise<void> => {
    content.set(path, sha256(bytes));
    byteCount += bytes.length;
    await write?.(path, bytes);
  };
  await readFiles(source, async (path, bytes) => {
    // Windows reads both names in any case.
    const name = path.toLowerCase();
    if (/(?:^|\/)\.npmrc[^/]*$/u.test(name)) return;
    if (name === "npmrc") {
      const settings = npmSettingsWithoutLogin(bytes.toString("utf8"));
      omittedSettingCount = settings.omitted;
      await add(`${NPM_PACKAGE}/${path}`, Buffer.from(settings.text, "utf8"));
      return;
    }
    // An earlier version somebody kept beside it (`npmrc.bak`) is no part of npm.
    if (name.startsWith("npmrc")) return;
    await add(`${NPM_PACKAGE}/${path}`, bytes);
    const launcher = LAUNCHER.exec(path)?.[1];
    if (launcher !== undefined) await add(launcher, bytes);
  });
  return { content, fileCount: content.size, byteCount, omittedSettingCount };
}

function sameContent(left: Content, right: Content): boolean {
  if (left.size !== right.size) return false;
  return [...left].every(([path, digest]) => right.get(path) === digest);
}

async function copyHolds(directory: string, expected: Content): Promise<boolean> {
  const found = new Map<string, string>();
  try {
    await readFiles(directory, (path, bytes) => {
      found.set(path, sha256(bytes));
    });
  } catch (error) {
    if (error instanceof NpmCopyRefusal || hasCode(error, "ENOENT")) return false;
    throw error;
  }
  return sameContent(found, expected);
}

async function installedNpmPackage(home: string): Promise<string> {
  try {
    const folder = await realpath(home);
    const source = await realpath(join(folder, "node_modules", "npm"));
    const inside = relative(folder, source);
    if (isAbsolute(inside) || inside.split(sep)[0] === "..") {
      throw new NpmCopyRefusal("outside-install");
    }
    return source;
  } catch (error) {
    if (hasCode(error, "ENOENT")) throw new NpmCopyRefusal("missing");
    throw error;
  }
}

/** What the copies ask of the machine; tests place them and end other processes. */
export interface NpmCopyHost {
  readonly parent: () => string;
  /** A new empty folder with this prefix, whose name no other process can predict. */
  readonly makeDirectory: (prefix: string) => Promise<string>;
  /** Whether a step can be granted this folder at all. */
  readonly grantable: (directory: string) => boolean;
  readonly processId: number;
  readonly processAlive: (processId: number) => boolean;
  readonly now: () => number;
}

const NODE_NPM_COPY_HOST: NpmCopyHost = {
  parent: tmpdir,
  makeDirectory: (prefix) => mkdtemp(prefix),
  // The supervisor grants folders on a drive only, never one on a network share.
  grantable: (directory) => process.platform !== "win32" || /^[A-Za-z]:\\/u.test(directory),
  processId: process.pid,
  processAlive: isProcessAlive,
  now: () => globalThis.performance.now(),
};

async function listedFolder(
  folder: string,
): Promise<{ readonly parent: string; readonly entries: readonly Dirent[] }> {
  const parent = await realpath(folder);
  return { parent, entries: await readdir(parent, { withFileTypes: true }) };
}

interface NpmCopy {
  readonly directory: string;
  readonly content: Content;
}

type NpmCopyOutcome = NpmSource & {
  readonly directory: string;
  readonly outcome: "copied" | "reused";
};

interface Cleanup {
  removedCopyCount: number;
  retainedCopyCount: number;
}

/** The copies one Keiko process made, by install folder. */
export class WindowsStepNpmStore {
  readonly #host: NpmCopyHost;
  readonly #copies = new Map<string, NpmCopy>();
  readonly #cured = new Map<string, { readonly count: number; readonly at: number }>();
  /** Every folder this process made and still owns, replaced ones included: a step may read one. */
  readonly #owned = new Set<string>();
  // One reader and writer at a time, so two checks never make or replace the same copy together.
  #last: Promise<unknown> = Promise.resolve();

  public constructor(host: NpmCopyHost = NODE_NPM_COPY_HOST) {
    this.#host = host;
  }

  public now(): number {
    return this.#host.now();
  }

  public refused(home: string): boolean {
    return (this.#cured.get(home)?.count ?? 0) >= CURED_REFUSALS;
  }

  /** Counts a cure by when Windows had refused the folder, not by when the step ended. */
  public confirm(home: string, at: number): void {
    const last = this.#cured.get(home);
    if (last !== undefined && at - last.at < CURE_DISTANCE_MS) return;
    this.#cured.set(home, { count: (last?.count ?? 0) + 1, at });
  }

  public ready(home: string, cleanup: Cleanup): Promise<NpmCopyOutcome> {
    const next = this.#last.then(() => this.#ready(home, cleanup));
    this.#last = next.catch(() => undefined);
    return next;
  }

  async #ready(home: string, cleanup: Cleanup): Promise<NpmCopyOutcome> {
    const source = await installedNpmPackage(home);
    const known = this.#copies.get(home);
    if (known !== undefined) {
      const installed = await readInstalledNpm(source);
      const intact = await copyHolds(known.directory, known.content);
      if (intact && sameContent(installed.content, known.content)) {
        return {
          ...installed,
          directory: known.directory,
          outcome: "reused",
        };
      }
      this.#copies.delete(home);
      if (!intact) await this.#removeCounted(known.directory, cleanup);
    }
    await this.#removeAbandoned(cleanup);
    return { ...(await this.#make(home, source, cleanup)), outcome: "copied" };
  }

  async #make(
    home: string,
    source: string,
    cleanup: Cleanup,
  ): Promise<NpmSource & { readonly directory: string }> {
    const prefix = `${COPY_PREFIX}${String(this.#host.processId)}-`;
    const directory = await realpath(
      await this.#host.makeDirectory(join(this.#host.parent(), prefix)),
    );
    this.#owned.add(directory);
    try {
      if (!this.#host.grantable(directory)) throw new NpmCopyRefusal("folder-unsupported");
      const installed = await readInstalledNpm(source, async (path, bytes) => {
        const target = join(directory, path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes, { flag: "wx" });
      });
      if (!(await copyHolds(directory, installed.content))) throw new NpmCopyRefusal("changed");
      this.#copies.set(home, { directory, content: installed.content });
      return { ...installed, directory };
    } catch (error) {
      if (!(await this.#remove(directory))) cleanup.retainedCopyCount += 1;
      throw error;
    }
  }

  // A folder that cannot be removed now keeps its name, and a later process tries again.
  async #remove(directory: string): Promise<boolean> {
    const removed = await rm(directory, REMOVAL).then(
      () => true,
      () => false,
    );
    if (removed) this.#owned.delete(directory);
    return removed;
  }

  // Cleaning up never decides whether a copy can be made; what stays is counted on the log line.
  async #removeCounted(directory: string, cleanup: Cleanup): Promise<void> {
    if (await this.#remove(directory)) cleanup.removedCopyCount += 1;
    else cleanup.retainedCopyCount += 1;
  }

  // Copies of Keiko processes that ended, complete or not. Another running Keiko keeps its own.
  async #removeAbandoned(cleanup: Cleanup): Promise<void> {
    const { parent, entries } = await listedFolder(this.#host.parent()).catch(() => {
      cleanup.retainedCopyCount += 1;
      return { parent: "", entries: [] };
    });
    const abandoned = entries.filter((entry) => {
      const owner = Number(COPY_NAME.exec(entry.name)?.[1]);
      if (!entry.isDirectory() || Number.isNaN(owner)) return false;
      if (this.#owned.has(join(parent, entry.name))) return false;
      return owner === this.#host.processId || !this.#host.processAlive(owner);
    });
    await Promise.all(
      abandoned.map((entry) => this.#removeCounted(join(parent, entry.name), cleanup)),
    );
  }
}

const processNpmStore = new WindowsStepNpmStore();

interface NpmCopyLog {
  readonly activityLog: ServerLogSink;
  readonly correlationId?: string | undefined;
}

type NpmLine = Readonly<Cleanup> &
  Pick<NpmSource, "fileCount" | "byteCount" | "omittedSettingCount"> & {
    readonly outcome: "copied" | "reused" | "unavailable" | "confirmed";
    readonly reason: "none" | Refusal | "copy-failed";
    readonly refusedFolder: "unknown" | "toolchain";
    readonly durationMs: number;
  };

const NO_COPY = {
  reason: "none",
  refusedFolder: "unknown",
  fileCount: 0,
  byteCount: 0,
  omittedSettingCount: 0,
  removedCopyCount: 0,
  retainedCopyCount: 0,
  durationMs: 0,
} as const;

function record(log: NpmCopyLog, line: Partial<NpmLine> & Pick<NpmLine, "outcome">): void {
  log.activityLog.write(
    activityLogEvent(
      WINDOWS_STEP_NPM_OPERATION,
      {
        correlationId: correlationIdOrUnknown(log.correlationId),
        ...(line.outcome === "unavailable"
          ? { level: "warn" as const, errorKind: "unavailable" as const }
          : {}),
      },
      { ...NO_COPY, ...line },
    ),
  );
}

async function recordedCopy(
  store: WindowsStepNpmStore,
  home: string,
  log: NpmCopyLog,
): Promise<string | undefined> {
  const started = store.now();
  const cleanup: Cleanup = { removedCopyCount: 0, retainedCopyCount: 0 };
  const durationMs = (): number => Math.max(0, Math.round(store.now() - started));
  try {
    const copy = await store.ready(home, cleanup);
    const { directory, content: _content, ...counts } = copy;
    record(log, { ...counts, ...cleanup, durationMs: durationMs() });
    return directory;
  } catch (error) {
    const reason = error instanceof NpmCopyRefusal ? error.reason : "copy-failed";
    record(log, { outcome: "unavailable", reason, ...cleanup, durationMs: durationMs() });
    if (reason === "copy-failed") reportCopyFailure(error, log.correlationId);
    return undefined;
  }
}

function reportCopyFailure(error: unknown, correlationId: string | undefined): void {
  emitServerDiagnostic(
    undefined,
    serverDiagnosticFromError({
      correlationId: correlationIdOrUnknown(correlationId),
      operation: "editor.verification.windows-step-npm",
      source: "editor.verification.windows-step-npm.copy-failed",
      error,
      redact: () => "Keiko could not copy npm for a Windows step.",
    }),
  );
}

// Stop ends this step's wait; the copy itself goes on and serves the next check.
async function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop = (): void => undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    stop = (): void => {
      reject(signal.reason instanceof Error ? signal.reason : new Error("stopped"));
    };
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** The npm copies one verification run may use; its steps can read them and never change them. */
export function windowsStepNpmCopies(
  log: NpmCopyLog,
  store: WindowsStepNpmStore = processNpmStore,
): WindowsStepNpmCopies {
  return {
    required: (home): boolean => store.refused(home),
    copy: async (home, signal): Promise<string | undefined> => {
      signal.throwIfAborted();
      return untilStopped(recordedCopy(store, home, log), signal);
    },
    confirmed: (home, refusedMsAgo): void => {
      store.confirm(home, store.now() - refusedMsAgo);
      record(log, { outcome: "confirmed", refusedFolder: "toolchain" });
    },
  };
}
