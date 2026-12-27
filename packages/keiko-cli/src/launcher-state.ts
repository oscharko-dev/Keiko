// Persistent record of generated launcher shortcut paths, written under the existing
// `.keiko/` state dir alongside `ui.pid` (see `lifecycle.ts`). The state file
// is plaintext JSON and contains ONLY:
//   - the absolute path of each generated shortcut,
//   - the SHA-256 hash of the content Keiko generated for that path at install time,
//   - the platform id and an ISO timestamp for human inspection.
//
// It MUST NOT contain credentials, model identifiers, workspace data, or any
// deployment-specific value (spec §"Security-critical patterns to NOT miss").
//
// SAFETY CONTRACT (spec §"Filesystem safety contract"):
//   - State file is opened with `O_NOFOLLOW` on POSIX; symlinks at the state path are
//     refused. On Windows the equivalent is to refuse if `lstat` reports a symlink.
//   - All writes are atomic via mkdtemp → write → atomicPublishRename (POSIX first-try;
//     Windows retries EPERM/EBUSY). The file lives under the user's `.keiko/`.
//   - The state dir itself is created with mode 0o700.
//   - `loadState` returns an empty state when the file is missing OR malformed; we never
//     throw on a missing/corrupt state file at read-time, but we DO refuse to write into
//     a symlinked state path.

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import {
  atomicPublishRename,
  WINDOWS_ATOMIC_RENAME_BACKOFF_MS,
} from "@oscharko-dev/keiko-security/fs-atomic-rename";
import {
  LauncherError,
  launcherFor,
  legacyWindowsLauncherInvokesScript,
  shortcutNamesDataFolder,
  type Platform,
} from "./launcher-platforms.js";
import type { SecurityLogSink } from "@oscharko-dev/keiko-security";
import {
  isRealpathContained,
  isSpelledWithin,
  isSpellingOf,
  resolveWithExistingAncestor,
} from "./launcher-paths.js";
import { emitStatePathRefusal } from "./security-log.js";
import { readSmallStateFile } from "./small-state-file.js";
import { STAGING_OWNERSHIP_MARKER } from "./state-paths.js";
import { safeForTerminal } from "./terminal-text.js";

export const LAUNCHER_STATE_VERSION = 1 as const;
const STATE_FILE_NAME = "launcher-state.json";
const HASH_HEX_RE = /^[0-9a-f]{64}$/;

export interface LauncherStateEntry {
  readonly path: string;
  readonly platform: Platform;
  readonly contentSha256: string;
  readonly createdAt: string;
}

export interface LauncherState {
  readonly version: 1;
  readonly entries: readonly LauncherStateEntry[];
}

export function hashContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** Checks a contained shortcut. An unreadable shortcut raises a read failure. */
export function classifyLauncherEntry(
  entry: LauncherStateEntry,
): "missing" | "modified" | "intact" | "legacy" | "legacy-windows-script" {
  const content = readSmallStateFile(entry.path);
  if (content === undefined) return "missing";
  if (hashContent(content) !== entry.contentSha256) return "modified";
  if (shortcutNamesDataFolder(content)) return "intact";
  return entry.platform === "win32" && legacyWindowsLauncherInvokesScript(content)
    ? "legacy-windows-script"
    : "legacy";
}

export function stateFilePath(stateDir: string): string {
  return join(stateDir, STATE_FILE_NAME);
}

function emptyState(): LauncherState {
  return { version: LAUNCHER_STATE_VERSION, entries: [] };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function isPlatform(v: unknown): v is Platform {
  return v === "linux" || v === "darwin" || v === "win32";
}

// F1 parse-time barrier: when a homedir is provided, every entry's `path` must realpath-
// contain to the approved installDir for its declared platform. An attacker who plants
// a state file with `path: "/home/u/.ssh/authorized_keys"` will have the entry SILENTLY
// DROPPED at parse time so neither `cmdRemove` (which would `unlinkSync`) nor `cmdStatus`
// (which would check the file contents) ever sees the attacker-controlled path. A stderr warning
// is emitted via `onWarn` so a planted entry is OBSERVABLE without crashing the workflow.
//
// When no homedir is provided (legacy callers and the low-level parse-shape tests in
// `launcher-state.test.ts`), the containment check is skipped — that callers don't
// touch the filesystem on the parsed value, so a shape-only check is acceptable. Every
// `launcher.ts` consumer threads homedir through.
interface LauncherStateReadIssue {
  readonly kind: "damaged" | "unreadable";
  readonly error?: unknown;
}

export interface ParseOptions {
  readonly onReadIssue?: ((issue: LauncherStateReadIssue) => void) | undefined;
  readonly homedir?: string | undefined;
  readonly onWarn?: ((message: string) => void) | undefined;
  /** Opt-in diagnostic observer. An unresolved shortcut is never returned as a contained entry. */
  readonly onUnresolvedEntry?: ((error: unknown) => void) | undefined;
  readonly securityLogSink?: SecurityLogSink | undefined;
}

function parseEntryShape(raw: unknown): LauncherStateEntry | null {
  if (!isObject(raw)) return null;
  const { path, platform, contentSha256, createdAt } = raw;
  if (typeof path !== "string" || path.length === 0) return null;
  if (!isPlatform(platform)) return null;
  if (typeof contentSha256 !== "string" || !HASH_HEX_RE.test(contentSha256)) return null;
  if (typeof createdAt !== "string") return null;
  return { path, platform, contentSha256, createdAt };
}

// A shortcut recorded while the home folder was reached through another link is still Keiko's own.
// Only a path that ends like a shortcut of this home folder gets that second look.
function isBelowRespelledHome(homedir: string, approvedDir: string, path: string): boolean {
  const ending = sep + join(relative(homedir, approvedDir), basename(path));
  return path.endsWith(ending) && isSpellingOf(homedir, path.slice(0, -ending.length));
}

// What the file system says about a path that no file can have: one with a NUL or an over-long name.
const NO_FILE_NAME: ReadonlySet<string | undefined> = new Set([
  "ERR_INVALID_ARG_VALUE",
  "ENAMETOOLONG",
]);

// The platform comes from the file. A folder that is not a full path on this host (a Windows folder
// read elsewhere) is one name in the start folder, which can be a link to anywhere, so it is refused
// before anything is looked at.
function isShortcutOfHome(homedir: string, approvedDir: string, path: string): boolean {
  if (!isAbsolute(approvedDir)) return false;
  try {
    // The spelling is judged first: the containment check itself reads the file system.
    const spelledInside =
      isSpelledWithin(approvedDir, path) ||
      isSpelledWithin(resolveWithExistingAncestor(approvedDir), path) ||
      isBelowRespelledHome(homedir, approvedDir, path);
    return spelledInside && isRealpathContained(approvedDir, path);
  } catch (error) {
    // Keiko never recorded such a path. Every other failure ends the load: records are kept then.
    if (NO_FILE_NAME.has((error as NodeJS.ErrnoException).code)) return false;
    throw error;
  }
}

type EntryContainment = "contained" | "refused" | "unresolved";

function entryContainment(entry: LauncherStateEntry, options: ParseOptions): EntryContainment {
  if (options.homedir === undefined) return "contained";
  const approvedDir = launcherFor(entry.platform).installDirFor(options.homedir);
  try {
    if (isShortcutOfHome(options.homedir, approvedDir, entry.path)) return "contained";
  } catch (error) {
    if (options.onUnresolvedEntry === undefined) throw error;
    options.onUnresolvedEntry(error);
    return "unresolved";
  }
  options.onWarn?.(
    `keiko launcher: refusing tampered state entry — path is outside the approved directory.\n  approved: ${approvedDir}\n  path:     ${safeForTerminal(entry.path)}\n`,
  );
  return "refused";
}

function rawLauncherEntries(raw: unknown): readonly unknown[] | undefined {
  if (!isObject(raw) || raw.version !== LAUNCHER_STATE_VERSION || !Array.isArray(raw.entries)) {
    return undefined;
  }
  const entries: readonly unknown[] = raw.entries;
  return entries;
}

function sortEntries(
  rawEntries: readonly unknown[],
  options: ParseOptions,
): { readonly entries: LauncherStateEntry[]; readonly refused: number } {
  const entries: LauncherStateEntry[] = [];
  let refused = 0;
  for (const item of rawEntries) {
    const shaped = parseEntryShape(item);
    if (shaped === null) {
      options.onReadIssue?.({ kind: "damaged" });
      continue;
    }
    const containment = entryContainment(shaped, options);
    if (containment === "contained") entries.push(shaped);
    else if (containment === "refused") refused += 1;
  }
  return { entries, refused };
}

export function parseState(raw: unknown, options: ParseOptions = {}): LauncherState {
  const rawEntries = rawLauncherEntries(raw);
  if (rawEntries === undefined) {
    options.onReadIssue?.({ kind: "damaged" });
    return emptyState();
  }
  const { entries, refused } = sortEntries(rawEntries, options);
  if (refused > 0) {
    options.onReadIssue?.({ kind: "damaged" });
    emitStatePathRefusal(options.securityLogSink, "launcher-records", refused);
  }
  return { version: LAUNCHER_STATE_VERSION, entries };
}

type WarnFn = (msg: string) => void;

function defaultWarn(msg: string): void {
  process.stderr.write(msg);
}

// Returns the lstat result, OR `null` to signal "treat as empty state". Refuses
// (throws LauncherError) when the state path is a symlink (defense-in-depth).
function statStateFile(
  file: string,
  warn: WarnFn,
  onIssue: ParseOptions["onReadIssue"],
): ReturnType<typeof lstatSync> | null {
  let stat;
  try {
    stat = lstatSync(file);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      onIssue?.({ kind: "unreadable", error: e });
      warn(`keiko launcher: cannot stat state file (${code ?? "unknown error"}): ${file}\n`);
    }
    return null;
  }
  if (stat.isSymbolicLink()) {
    throw new LauncherError(
      "STATE_SYMLINK_REFUSED",
      `keiko launcher: state file is a symlink and was refused: ${file}`,
    );
  }
  if (!stat.isFile()) {
    onIssue?.({ kind: "damaged" });
    return null;
  }
  return stat;
}

function readStateRaw(
  file: string,
  warn: WarnFn,
  onIssue: ParseOptions["onReadIssue"],
): string | null {
  try {
    return readWithoutFollow(file);
  } catch (e) {
    if (e instanceof LauncherError) throw e;
    onIssue?.({ kind: "unreadable", error: e });
    const code = (e as NodeJS.ErrnoException).code;
    warn(`keiko launcher: cannot read state file (${code ?? "unknown error"}): ${file}\n`);
    return null;
  }
}

// Reads the state file, refusing to follow symlinks at the state path. Returns the empty
// state if the file is missing, unreadable, malformed, or contains an unrecognised version.
// The loader throws LauncherError for a linked or oversized state file and an opened non-file.
//
// When `options.homedir` is provided, every parsed entry is also containment-checked
// against the approved installDir for its declared platform (F1 parse-time barrier).
// Tampered entries are silently dropped and reported via `options.onWarn`.
//
// F6 error classification: ENOENT (missing file) is the silent-empty path; any other
// `lstat`/read failure (EACCES/EIO/EISDIR) is surfaced via `options.onWarn` so the user
// sees a signal instead of a phantom empty state. We still return `emptyState()` so the
// workflow continues — `loadState` is best-effort by contract.
export function loadState(stateDir: string, options: ParseOptions = {}): LauncherState {
  const file = stateFilePath(stateDir);
  const warn: WarnFn = options.onWarn ?? defaultWarn;
  if (statStateFile(file, warn, options.onReadIssue) === null) return emptyState();
  const raw = readStateRaw(file, warn, options.onReadIssue);
  if (raw === null) return emptyState();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    options.onReadIssue?.({ kind: "damaged", error });
    warn(`keiko launcher: state file is not valid JSON; ignoring: ${file}\n`);
    return emptyState();
  }
  return parseState(parsed, options);
}

function distinctShortcutEntries(entries: readonly LauncherStateEntry[]): {
  readonly shortcuts: readonly LauncherStateEntry[];
  readonly hasConflicts: boolean;
} {
  const distinct = new Map<string, LauncherStateEntry>();
  const conflicting = new Set<string>();
  for (const entry of entries) {
    const previous = distinct.get(entry.path);
    if (previous === undefined) distinct.set(entry.path, entry);
    else if (
      previous.contentSha256 !== entry.contentSha256 ||
      previous.platform !== entry.platform
    ) {
      conflicting.add(entry.path);
    }
  }
  return {
    shortcuts: [...distinct.values()].filter((entry) => !conflicting.has(entry.path)),
    hasConflicts: conflicting.size > 0,
  };
}

/** Inspect one snapshot, including whether the loader could account for every record. */
export function inspectLauncherState(
  stateDir: string,
  options: Omit<ParseOptions, "onUnresolvedEntry">,
): {
  readonly state: LauncherState;
  readonly shortcuts: readonly LauncherStateEntry[];
  readonly issue: LauncherStateReadIssue["kind"] | undefined;
} {
  let issue: LauncherStateReadIssue["kind"] | undefined;
  const reportReadIssue = (finding: LauncherStateReadIssue): void => {
    if (issue !== "unreadable") issue = finding.kind;
    options.onReadIssue?.(finding);
  };
  let state = emptyState();
  try {
    state = loadState(stateDir, {
      ...options,
      onReadIssue: reportReadIssue,
      onUnresolvedEntry: (error): void => {
        reportReadIssue({ kind: "unreadable", error });
      },
    });
  } catch (error) {
    const damaged =
      error instanceof SyntaxError ||
      (error instanceof LauncherError &&
        ["STATE_TOO_LARGE", "STATE_NOT_REGULAR"].includes(error.code));
    reportReadIssue({ kind: damaged ? "damaged" : "unreadable", error });
  }
  const { shortcuts, hasConflicts } = distinctShortcutEntries(state.entries);
  if (hasConflicts) reportReadIssue({ kind: "damaged" });
  return { state, shortcuts, issue };
}

// F5: cap on the state-file size we will allocate a Buffer for. The launcher records
// a handful of entries (~ a few hundred bytes each); 1 MiB is overwhelming headroom
// and prevents a hostile/corrupt 1 GB state file from OOM-ing the launcher.
export const MAX_STATE_FILE_BYTES = 1 << 20;

// O_NOFOLLOW-based read: refuses to traverse a symlink at the final path component.
// We avoid `readFileSync(file)` because it would follow a symlink. On Windows the
// O_NOFOLLOW flag is undefined; we fall back to a normal open after the `lstat` check
// in `loadState` has already proved the path is not a link.
function readWithoutFollow(file: string): string {
  const nofollow = (fsConstants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  const nonblock = (fsConstants as { O_NONBLOCK?: number }).O_NONBLOCK ?? 0;
  const fd = openSync(file, fsConstants.O_RDONLY | nofollow | nonblock);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile())
      throw new LauncherError("STATE_NOT_REGULAR", "launcher state must be a regular file");
    if (stat.size > MAX_STATE_FILE_BYTES) {
      throw new LauncherError(
        "STATE_TOO_LARGE",
        `keiko launcher: state file exceeds ${String(MAX_STATE_FILE_BYTES)} bytes (got ${String(stat.size)}); refusing to load.`,
      );
    }
    if (stat.size === 0) return "";
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

// Atomic write via mkdtemp → write → rename. The state dir is created with mode 0o700.
// The final rename is atomic on POSIX and best-effort on Windows; both are acceptable
// for a user-local state file. If the final path is a symlink we refuse before write
// (defense-in-depth: a hostile state-dir actor could plant a symlink to /etc/passwd).
export function saveState(stateDir: string, state: LauncherState): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = stateFilePath(stateDir);
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) {
      throw new LauncherError(
        "STATE_SYMLINK_REFUSED",
        `keiko launcher: state file is a symlink and was refused: ${file}`,
      );
    }
  } catch (e) {
    if (e instanceof LauncherError) throw e;
    // ENOENT — fine; we're about to create it.
  }
  const tmpDir = mkdtempSync(join(stateDir, ".launcher-state-"));
  const tmpFile = join(tmpDir, "state.json");
  try {
    // PR-review follow-up (Codex thread 3770922333): drop the ownership marker file first so
    // state-paths.ts's isMkdtempOwnedDir classifier can distinguish this Keiko staging
    // directory from any customer-created directory that happens to match the same prefix +
    // 6-alphanum shape. Without the marker, `keiko uninstall --state` walks past a look-alike
    // directory rather than recursively deleting a user-owned tree.
    //
    // PR-review follow-ups (KfQ threads 3771862670 + 3771862741): propagate marker write
    // failures so the shared finally rmSync cleans up the tmpDir immediately — swallowing
    // left the caller with a marker-less staging dir that a later `uninstall --state` sweep
    // would skip, leaving stray temp data behind. Create with mode 0o600 so the marker
    // cannot leak information about staging directory presence to other local users.
    writeFileSync(join(tmpDir, STAGING_OWNERSHIP_MARKER), "", { encoding: "utf8", mode: 0o600 });
    writeFileSync(tmpFile, JSON.stringify(state, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    atomicPublishRename(tmpFile, file, {
      rename: renameSync,
      backoffMs: WINDOWS_ATOMIC_RENAME_BACKOFF_MS,
    });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function upsertEntry(state: LauncherState, entry: LauncherStateEntry): LauncherState {
  const others = state.entries.filter((e) => e.path !== entry.path);
  return { version: LAUNCHER_STATE_VERSION, entries: [...others, entry] };
}

export function removeEntry(state: LauncherState, path: string): LauncherState {
  return {
    version: LAUNCHER_STATE_VERSION,
    entries: state.entries.filter((e) => e.path !== path),
  };
}

export function findEntry(state: LauncherState, path: string): LauncherStateEntry | undefined {
  return state.entries.find((e) => e.path === path);
}
