// `keiko launcher` — generates a reversible, user-local OS shortcut that starts the local
// Keiko server in one user action. CLI-only surface; no UI route, no server change, no
// new runtime dependency. Per ADR-0024 D8 / D9 #125 checklist:
//
//   - No postinstall side effect; shortcut creation is explicitly user-invoked.
//   - The generated file uses a checked executable and port, with folder names passed as data.
//   - Removal command documented and tested: `keiko launcher remove`.
//   - No admin/root required: install paths are user-local (`~/.local/share/...`,
//     `~/Applications/...`, `%APPDATA%\Microsoft\Windows\Start Menu\Programs\...`).
//   - Generated locations enumerated below.
//
// SUBCOMMANDS:
//   keiko launcher install [--dry-run] [--explain] [--port PORT]
//   keiko launcher remove [--dry-run] [--explain]
//   keiko launcher status
//   keiko launcher --help
//
// GENERATED FILE LOCATIONS (per-platform, user-local approved directories — these are the
// only directories the launcher will ever write to; the resolved target is realpath-
// contained against the approved directory before any write):
//   Linux:   ~/.local/share/applications/keiko.desktop
//   macOS:   ~/Applications/Keiko Launcher.command
//   Windows: %APPDATA%\Microsoft\Windows\Start Menu\Programs\Keiko.bat
//
// The launcher does NOT import lifecycle.ts; the generated shortcut spawns
// `keiko start --open` as a subprocess. This keeps the launcher independent of the
// lifecycle handler's runtime.

import { randomUUID } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  fstatSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir as defaultHomedir } from "node:os";
import { dirname, join } from "node:path";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import { resolveWindowsPowerShellExecutable } from "@oscharko-dev/keiko-security";
import type { CliIo } from "./runner.js";
import { emitLauncherEntryForm, type LauncherEntryForm } from "./launcher-activity-log.js";
import {
  LauncherError,
  isExecPathSafe,
  launcherFor,
  validatePort,
  windowsLauncherNeedsPowerShell,
  type LauncherContentInput,
  type Platform,
  type PlatformLauncher,
} from "./launcher-platforms.js";
import {
  RENEW_SHORTCUT,
  RENEW_WINDOWS_SCRIPT_SHORTCUT,
  shortcutLocationForInstall,
  shortcutUiDataDir,
} from "./launcher-location.js";
import { assertRealpathContained } from "./launcher-paths.js";
import { emitNativeUiOwnership } from "./lifecycle-native-activity.js";
import { withUiLifecycleGuard, type UiLifecycleGuardOptions } from "./ui-lifecycle-guard.js";
import {
  classifyLauncherEntry,
  findEntry,
  hashContent,
  inspectLauncherState,
  removeEntry,
  saveState,
  upsertEntry,
  type LauncherState,
  type LauncherStateEntry,
} from "./launcher-state.js";
import {
  installLayoutOverrideEvidence,
  resolveKeikoBinary,
  writeInstallLayoutOverrideEvidence,
  writeInstallLayoutOverrideEvidenceWithFactory,
} from "./install-layout.js";
import { assertStartFolders, resolveContainedStateDir } from "./state-paths.js";
import {
  createCliSecurityLogSink,
  createIndependentCliControlLogSink,
  createShortcutControlLogSink,
  emitCliWindowsSystemFailure,
  emitStatePathRefusal,
  type CliSecurityLogSinkFactory,
} from "./security-log.js";
import { safeForTerminal } from "./terminal-text.js";
import { emitRepairRecordsVerdict } from "./repair.js";
import { readSmallStateFile } from "./small-state-file.js";
import type { SecurityLogSink } from "@oscharko-dev/keiko-security";

type LauncherSubcommand = "install" | "remove" | "status";

const USAGE = `Usage:
  keiko launcher install [--dry-run] [--explain] [--port PORT]
  keiko launcher remove  [--dry-run] [--explain]
  keiko launcher status
  keiko launcher --help

Generates a user-local OS shortcut that runs \`keiko start --open\` in one user action.
Generated file locations:
  Linux:   ~/.local/share/applications/keiko.desktop
  macOS:   ~/Applications/Keiko Launcher.command
  Windows: %APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Keiko.bat
`;

export interface LauncherCliDeps {
  readonly cwd?: string | undefined;
  readonly homedir?: () => string;
  readonly platform?: () => NodeJS.Platform;
  // Test seam: resolves the running keiko CLI's binary path. Defaults to a pure-node
  // resolution: prefer process.argv[1] if absolute + existsSync; else search PATH.
  readonly resolveExe?: (env: EnvSource) => string;
  // Test seam for sanity: which directory `.keiko/launcher-state.json` lives in.
  // Defaults to `<cwd>/.keiko`.
  readonly stateDir?: string;
  readonly resolveWindowsPowerShell?: ((env: EnvSource) => string) | undefined;
  readonly securityLogSinkFactory?: CliSecurityLogSinkFactory | undefined;
}

interface InstallArgs {
  readonly dryRun: boolean;
  readonly explain: boolean;
  readonly port: number | undefined;
}

interface RemoveArgs {
  readonly dryRun: boolean;
  readonly explain: boolean;
}

interface ParsedArgs<T> {
  readonly ok: true;
  readonly value: T;
}

interface ParseFail {
  readonly ok: false;
  readonly message: string;
}

type ParseResult<T> = ParsedArgs<T> | ParseFail;

function parsePortFlag(value: string | undefined): ParseResult<number> {
  if (value === undefined || value.startsWith("--")) {
    return { ok: false, message: "missing value for --port" };
  }
  if (!/^\d{1,5}$/.test(value)) {
    return { ok: false, message: `invalid --port value: ${value}` };
  }
  try {
    return { ok: true, value: validatePort(Number(value)) };
  } catch (e) {
    if (e instanceof LauncherError) return { ok: false, message: e.message };
    throw e;
  }
}

function parseInstallArgs(rest: readonly string[]): ParseResult<InstallArgs> {
  let dryRun = false;
  let explain = false;
  let port: number | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--explain") {
      explain = true;
    } else if (arg === "--port") {
      const parsed = parsePortFlag(rest[i + 1]);
      if (!parsed.ok) return parsed;
      port = parsed.value;
      i += 1;
    } else {
      return { ok: false, message: `unknown flag: ${arg ?? "(undefined)"}` };
    }
  }
  return { ok: true, value: { dryRun, explain, port } };
}

function parseRemoveArgs(rest: readonly string[]): ParseResult<RemoveArgs> {
  let dryRun = false;
  let explain = false;
  for (const arg of rest) {
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--explain") {
      explain = true;
      continue;
    }
    return { ok: false, message: `unknown flag: ${arg}` };
  }
  return { ok: true, value: { dryRun, explain } };
}

function defaultResolveExe(env: EnvSource): string {
  const resolution = resolveKeikoBinary(process.cwd(), env, process.argv);
  if (resolution === undefined) {
    throw new LauncherError(
      "EXE_NOT_FOUND",
      "keiko launcher: cannot locate the `keiko` executable on PATH. Install with `npm install -g @oscharko-dev/keiko` before re-running.",
    );
  }
  return resolution.binPath;
}

// Path-containment helpers (realpathSync + ancestor walk) live in `./launcher-paths.ts`
// so `launcher-state.ts` can apply the same boundary at state-file parse time.

// Adapts the CliIo writer to the `onWarn(msg)` shape consumed by `loadState`. We wrap
// in a block body (not an arrow shorthand) because `io.err` returns `void`, and the
// `no-confusing-void-expression` lint rule forbids implicit-return shorthand-void.
function ioWarn(io: CliIo): (msg: string) => void {
  return (msg: string): void => {
    io.err(msg);
  };
}

function assertApprovedDirNotSymlink(approvedDir: string): void {
  try {
    const stat = lstatSync(approvedDir);
    if (stat.isSymbolicLink()) {
      throw new LauncherError(
        "APPROVED_DIR_SYMLINK_REFUSED",
        `keiko launcher: approved directory is a symlink and was refused: ${approvedDir}`,
      );
    }
  } catch (e) {
    if (e instanceof LauncherError) throw e;
    // ENOENT — fine; we'll mkdir it below.
  }
}

function assertTargetNotSymlink(target: string): void {
  try {
    const stat = lstatSync(target);
    if (stat.isSymbolicLink()) {
      throw new LauncherError(
        "TARGET_SYMLINK_REFUSED",
        `keiko launcher: refusing to write through a symlink at: ${target}`,
      );
    }
  } catch {
    // ENOENT — fine, target will be created.
  }
}

// Exclusive creation uses O_WRONLY|O_CREAT|O_EXCL so we can never overwrite an
// existing file. If the file already exists we read it for content-hash comparison
// (idempotent re-install / collision detection). On POSIX we also pass O_NOFOLLOW so a
// symlink at the final path component is rejected; on Windows the lstat above is the
// only available guard.
//
// MINOR (verifier): the `existsSync(targetPath)` check in `cmdInstall` and the `openSync`
// call below form a TOCTOU window. The O_EXCL flag closes it — if another process plants
// a file at `target` between the two calls, `openSync` raises `EEXIST` and we surface a
// `TARGET_EXISTS` LauncherError (user-readable) rather than letting the raw ErrnoException
// propagate. The conversion is the only reason we catch+rethrow here.
function openNewShortcut(target: string, mode: number): number {
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const nofollow = (fsConstants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | nofollow;
  try {
    return openSync(target, flags, mode);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      throw new LauncherError(
        "TARGET_EXISTS",
        `keiko launcher: ${target} appeared between the pre-flight existsSync check and the O_EXCL open. Refusing to overwrite (TOCTOU defense).`,
      );
    }
    throw e;
  }
}

// F4: when `KEIKO_STATE_DIR` is set, its resolved path MUST be contained under the
// user's homedir. Without this guard, an attacker who can plant the env var (wrapper
// script in PATH, dev-container `.env`, exported in a parent shell) can combine with
// F1 to steer the launcher state file to a world-writable location and from there to
// arbitrary-file primitives. Delegated to `resolveContainedStateDir` in
// `state-paths.ts` so `keiko start|stop|status|restart` enforces the SAME rule with
// the SAME `STATE_DIR_ESCAPE` classification (#KEIKO-0330).
function defaultStateDir(cwd: string, env: EnvSource, home: string): string {
  return resolveContainedStateDir(cwd, env, home);
}

interface InstallPlan {
  readonly platform: Platform;
  readonly approvedDir: string;
  readonly targetPath: string;
  readonly content: string;
  readonly fileMode: number;
}

type LauncherExecutable = Pick<LauncherContentInput, "exe" | "cliEntry">;

/**
 * A script entry is run by this Node, so the launcher needs no `node` on the PATH it starts with. A
 * Linux or macOS launcher writes paths unquoted, so where this Node's path cannot stand there the
 * entry is named alone and finds `node` itself. Windows carries any path.
 */
function launcherExecutable(
  exe: string,
  platform: Platform,
): { readonly form: LauncherEntryForm; readonly executable: LauncherExecutable } {
  if (!/\.[cm]?js$/iu.test(exe)) return { form: "program-only", executable: { exe } };
  if (platform !== "win32" && !isExecPathSafe(process.execPath)) {
    return { form: "entry-only-unsafe-node-path", executable: { exe } };
  }
  return { form: "node-and-entry", executable: { exe: process.execPath, cliEntry: exe } };
}

function buildInstallPlan(
  launcher: PlatformLauncher,
  homedir: string,
  args: InstallArgs,
  executable: Pick<LauncherContentInput, "exe" | "cliEntry">,
  location: string,
  resolveWindowsPowerShell: () => string,
): InstallPlan {
  const approvedDir = launcher.installDirFor(homedir);
  const targetPath = join(approvedDir, launcher.safeFileName());
  const contentInput: LauncherContentInput = {
    ...executable,
    port: args.port,
    location,
    ...(launcher.id === "win32" &&
    windowsLauncherNeedsPowerShell(executable.exe, executable.cliEntry)
      ? {
          windowsPowerShellPath: resolveWindowsPowerShell(),
        }
      : {}),
  };
  const content = launcher.generateContent(contentInput);
  return {
    platform: launcher.id,
    approvedDir,
    targetPath,
    content,
    fileMode: launcher.fileMode,
  };
}

function describePlan(plan: InstallPlan, explain: boolean): string {
  const lines: string[] = [];
  lines.push(
    `platform: ${plan.platform}`,
    `path:     ${plan.targetPath}`,
    `mode:     0o${plan.fileMode.toString(8)}`,
  );
  if (explain) {
    lines.push(
      "--- begin generated content ---",
      plan.content.replaceAll("\r\n", "\n"),
      "--- end generated content ---",
      "Remove with: keiko launcher remove",
    );
  }
  return lines.join("\n") + "\n";
}

function planToEntry(plan: InstallPlan): LauncherStateEntry {
  return {
    path: plan.targetPath,
    platform: plan.platform,
    contentSha256: hashContent(plan.content),
    createdAt: new Date().toISOString(),
  };
}

function recordShortcut(
  stateDir: string,
  state: LauncherState,
  entry: LauncherStateEntry,
  sink: SecurityLogSink | undefined,
): void {
  try {
    saveState(stateDir, upsertEntry(state, entry));
  } catch (error) {
    emitStatePathRefusal(sink, "launcher-records", 1, "unavailable");
    throw error;
  }
}

function handleExistingTarget(
  plan: InstallPlan,
  stateDir: string,
  state: LauncherState,
  io: CliIo,
  inspectionSink: SecurityLogSink | undefined,
): number {
  let existing: string | undefined;
  try {
    existing = readSmallStateFile(plan.targetPath);
    if (existing === undefined) throw new Error("shortcut disappeared before the read");
  } catch (error) {
    emitStatePathRefusal(inspectionSink, "launcher-records", 1, "unavailable");
    throw new LauncherError(
      "TARGET_UNREADABLE",
      `keiko launcher: cannot read the existing file at ${plan.targetPath} to compare content — ${errorCodeOf(error)}. Check that the shortcut is a small regular local file with read access before retrying.`,
    );
  }
  if (existing !== plan.content) {
    throw new LauncherError(
      "TARGET_FOREIGN",
      `keiko launcher: refusing to overwrite ${plan.targetPath}.\nA file with different content already exists. Move or remove it manually before re-running.`,
    );
  }
  recordShortcut(stateDir, state, planToEntry(plan), inspectionSink);
  io.out(`Keiko launcher already installed at ${plan.targetPath} (idempotent).\n`);
  return 0;
}

// KEIKO-0795: extract only the errno code from an unknown fs failure. Never include the
// full ErrnoException message (which can quote absolute paths) in the LauncherError line.
function errorCodeOf(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return "not readable as a small regular file";
}

function validateInstallLocation(deps: InstallContext, env: EnvSource, home: string): string {
  const location = shortcutLocationForInstall(deps.cwd, deps.stateDir, env, home);
  assertStartFolders(deps.cwd, deps.stateDir, env);
  return location;
}

function cmdInstall(
  args: InstallArgs,
  io: CliIo,
  env: EnvSource,
  deps: InstallContext,
): number | Promise<number> {
  const launcher = launcherFor(deps.platform());
  const home = deps.homedir();
  const records = { ...deps, homedir: home };
  const dryRun = args.dryRun || args.explain;
  const install = (): number => {
    const location = validateInstallLocation(deps, env, home);
    writeInstallLayoutOverrideEvidence(deps.inspectionSink, env);
    const { form, executable } = launcherExecutable(deps.resolveExe(env), launcher.id);
    const plan = buildInstallPlan(launcher, home, args, executable, location, () =>
      deps.resolveWindowsPowerShell(env),
    );
    assertRealpathContained(plan.approvedDir, plan.targetPath);
    if (!dryRun) {
      // A dry run writes no shortcut and therefore no line either.
      emitLauncherEntryForm(records.securityLogSink, form, deps.correlationId);
      return publishInstall(plan, io, records);
    }
    requireLauncherRecords(io, records);
    io.out(describePlan(plan, args.explain));
    if (args.dryRun) io.out("(dry run — no file written.)\n");
    return 0;
  };
  if (dryRun) return install();
  validateInstallLocation(deps, env, home);
  return runLauncherMutation(io, records, install, {
    launcherProjectDir: deps.cwd,
    shortcutUiDataDir: shortcutUiDataDir(env),
  });
}

// A failed publication can mean the rename never happened or just that staging cleanup
// failed afterwards. The on-disk entry decides. Never unlink by content alone: a replacement
// could be identical. Hold the exclusive file open through this check under the lifecycle guard.
function undoUnrecordedShortcut(fd: number, plan: InstallPlan): void {
  const { approvedDir, targetPath, content } = plan;
  assertApprovedDirNotSymlink(approvedDir);
  assertRealpathContained(approvedDir, targetPath);
  if (readSmallStateFile(targetPath) !== content) return;
  const held = fstatSync(fd, { bigint: true });
  const named = lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
  if (named === undefined || !named.isFile() || named.nlink !== 1n) return;
  if (held.dev !== named.dev || held.ino !== named.ino || named.ino === 0n) return;
  unlinkSync(targetPath);
}

function createRecordedShortcut(
  plan: InstallPlan,
  records: RecordedLaunchersContext,
  state: LauncherState,
  io: CliIo,
): void {
  const entry = planToEntry(plan);
  const fd = openNewShortcut(plan.targetPath, plan.fileMode);
  try {
    writeFileSync(fd, plan.content, "utf8");
    // The executable bit matters for a macOS command shortcut. Only change the held file.
    if (process.platform !== "win32") fchmodSync(fd, plan.fileMode);
    const sink = records.inspectionSink ?? records.securityLogSink;
    recordShortcut(records.stateDir, state, entry, sink);
  } catch (error) {
    const persisted = findEntry(requireLauncherRecords(io, records), entry.path);
    if (persisted?.contentSha256 !== entry.contentSha256) undoUnrecordedShortcut(fd, plan);
    throw error;
  } finally {
    closeSync(fd);
  }
}

function publishInstall(plan: InstallPlan, io: CliIo, records: RecordedLaunchersContext): number {
  const state = requireLauncherRecords(io, records);
  mkdirSync(plan.approvedDir, { recursive: true, mode: 0o755 });
  assertApprovedDirNotSymlink(plan.approvedDir);
  assertTargetNotSymlink(plan.targetPath);
  if (existsSync(plan.targetPath)) {
    const sink = records.inspectionSink ?? records.securityLogSink;
    return handleExistingTarget(plan, records.stateDir, state, io, sink);
  }
  createRecordedShortcut(plan, records, state, io);
  io.out(`Installed Keiko launcher at ${plan.targetPath}.\n`);
  io.out("Remove with: keiko launcher remove\n");
  return 0;
}

type RemoveOutcome = "missing" | "refused" | "would-delete" | "removed";

// F1 remove-time barrier: even though parseState filters out-of-bounds entries at load
// time, we repeat the containment check here so a state row that bypassed the parser
// (e.g. via a future call site without homedir context) cannot reach `unlinkSync` with
// an attacker-controlled path. The throw is caught by `runLauncherCli` and surfaced as
// a non-zero exit before the command opens or deletes an out-of-bounds path.
function processRemoveEntry(
  entry: LauncherStateEntry,
  args: RemoveArgs,
  io: CliIo,
  homedir: string,
  securityLogSink: SecurityLogSink | undefined,
): RemoveOutcome {
  assertRealpathContained(launcherFor(entry.platform).installDirFor(homedir), entry.path);
  let health: ReturnType<typeof classifyLauncherEntry>;
  try {
    health = classifyLauncherEntry(entry);
  } catch (error) {
    emitStatePathRefusal(securityLogSink, "launcher-records", 1, "unavailable");
    io.err(
      `refusing: ${safeForTerminal(entry.path)} (unreadable — ${errorCodeOf(error)}; not deleted)\n`,
    );
    return "refused";
  }
  if (health === "missing") {
    const record = args.dryRun || args.explain ? "state would be cleared" : "state cleared";
    io.out(`missing: ${safeForTerminal(entry.path)} (already gone — ${record})\n`);
    return "missing";
  }
  if (health === "modified") {
    io.err(
      `refusing: ${safeForTerminal(entry.path)} (content does not match the launcher Keiko generated; not deleted)\n`,
    );
    return "refused";
  }
  if (args.dryRun || args.explain) {
    io.out(`would-delete: ${safeForTerminal(entry.path)}\n`);
    return "would-delete";
  }
  unlinkSync(entry.path);
  io.out(`removed: ${safeForTerminal(entry.path)}\n`);
  return "removed";
}

export interface RemoveLauncherResult {
  readonly removed: number;
  readonly refused: number;
  readonly missing: number;
}

interface LauncherRemovalContext extends RecordedLaunchersContext {
  readonly dryRun: boolean;
}

/** Inspect the records before another uninstall step can change the installation. */
export function prepareLauncherShortcutRemoval(
  io: CliIo,
  deps: LauncherRemovalContext,
): () => RemoveLauncherResult {
  requireLauncherRecords(io, deps);
  // Uninstall can wait for the UI to stop. Judge the current records again before deleting.
  return () => removeLauncherShortcuts(io, deps);
}

export function removeLauncherShortcuts(
  io: CliIo,
  deps: LauncherRemovalContext,
): RemoveLauncherResult {
  return removeRecordedShortcuts(io, deps, requireLauncherRecords(io, deps));
}

/** Recheck each target's recorded digest before removing it and prune only settled records. */
function removeRecordedShortcuts(
  io: CliIo,
  deps: LauncherRemovalContext,
  state: LauncherState,
): RemoveLauncherResult {
  if (state.entries.length === 0) {
    io.out("Keiko launcher: nothing to remove (no recorded shortcuts).\n");
    return { removed: 0, refused: 0, missing: 0 };
  }
  const removeArgs: RemoveArgs = { dryRun: deps.dryRun, explain: false };
  let nextState = state;
  let removed = 0;
  let refused = 0;
  let missing = 0;
  for (const entry of state.entries) {
    const outcome = processRemoveEntry(
      entry,
      removeArgs,
      io,
      deps.homedir,
      deps.inspectionSink ?? deps.securityLogSink,
    );
    if (outcome === "missing" || outcome === "removed")
      nextState = removeEntry(nextState, entry.path);
    if (outcome === "removed") removed += 1;
    else if (outcome === "refused") refused += 1;
    else if (outcome === "missing") missing += 1;
  }
  if (!deps.dryRun) {
    saveState(deps.stateDir, nextState);
    io.out(`Keiko launcher: removed ${String(removed)} shortcut(s).\n`);
  }
  return { removed, refused, missing };
}

interface RecordedLaunchersContext {
  readonly stateDir: string;
  readonly homedir: string;
  readonly securityLogSink?: SecurityLogSink | undefined;
  readonly inspectionSink?: SecurityLogSink | undefined;
}

function inspectRecords(
  io: CliIo,
  deps: RecordedLaunchersContext,
): ReturnType<typeof inspectLauncherState> {
  const snapshot = inspectLauncherState(deps.stateDir, {
    homedir: deps.homedir,
    onWarn: ioWarn(io),
    securityLogSink: deps.securityLogSink,
  });
  if (snapshot.issue !== undefined) {
    emitStatePathRefusal(
      deps.inspectionSink ?? deps.securityLogSink,
      "launcher-records",
      1,
      "unavailable",
    );
  }
  return snapshot;
}

function launcherRecordsError(issue: "damaged" | "unreadable"): LauncherError {
  const message =
    issue === "damaged"
      ? "keiko launcher: launcher-state.json is damaged. Restore a valid copy or move it aside before reinstalling shortcuts."
      : "keiko launcher: launcher-state.json or a recorded shortcut could not be read safely. Check read access and replace any symlink with a regular file.";
  return new LauncherError("LAUNCHER_RECORDS_INCOMPLETE", message);
}

function requireLauncherRecords(io: CliIo, deps: RecordedLaunchersContext): LauncherState {
  const { state, issue } = inspectRecords(io, deps);
  if (issue !== undefined) throw launcherRecordsError(issue);
  return state;
}

async function runLauncherMutation(
  io: CliIo,
  deps: RecordedLaunchersContext,
  operation: () => number,
  guardScope: UiLifecycleGuardOptions,
): Promise<number> {
  try {
    const guarded = await withUiLifecycleGuard(
      deps.stateDir,
      true,
      () => Promise.resolve(operation()),
      deps.homedir,
      { ...guardScope, requireResolvedState: true },
    );
    if (guarded.kind === "complete") return guarded.value;
  } catch (error) {
    if (
      error instanceof LauncherError &&
      (error.code === "SHORTCUT_FOLDER_LINKED" || error.code === "SHORTCUT_GUARD_OVERLAP")
    ) {
      emitStatePathRefusal(deps.inspectionSink, "launcher-records", 1);
    }
    throw error;
  }
  emitNativeUiOwnership(deps.inspectionSink ?? deps.securityLogSink, "reservation", "held");
  io.err(
    "keiko launcher: another UI lifecycle operation is in progress. Try again when it finishes.\n",
  );
  return 1;
}

function cmdRemove(
  args: RemoveArgs,
  io: CliIo,
  deps: RecordedLaunchersContext,
  cwd: string,
): number | Promise<number> {
  const dryRun = args.dryRun || args.explain;
  const remove = (): number => {
    resolveContainedStateDir(cwd, {}, deps.homedir, deps.stateDir);
    return removeLauncherShortcuts(io, { ...deps, dryRun }).refused > 0 ? 1 : 0;
  };
  return dryRun ? remove() : runLauncherMutation(io, deps, remove, { launcherProjectDir: cwd });
}

function cmdStatus(io: CliIo, deps: RecordedLaunchersContext): number {
  const { shortcuts, issue } = inspectRecords(io, deps);
  if (issue !== undefined) io.err(`${launcherRecordsError(issue).message}\n`);
  else if (shortcuts.length === 0) {
    io.out("Keiko launcher: no shortcuts recorded.\n");
  }
  let renewalRequiredCount = 0;
  for (const entry of shortcuts) {
    if (reportShortcutStatus(entry, io, deps.inspectionSink)) renewalRequiredCount += 1;
  }
  if (renewalRequiredCount > 0) {
    emitRepairRecordsVerdict(deps.inspectionSink, {
      records: "launcher-records",
      outcome: "renewal-required",
      surface: "launcher-status",
      renewalRequiredCount,
    });
    return 1;
  }
  return issue === undefined ? 0 : 1;
}

function reportShortcutStatus(
  entry: LauncherStateEntry,
  io: CliIo,
  sink: SecurityLogSink | undefined,
): boolean {
  const prefix = `${safeForTerminal(entry.path)}\t`;
  try {
    const health = classifyLauncherEntry(entry);
    if (health === "legacy-windows-script") {
      io.out(`${prefix}renewal required. ${RENEW_WINDOWS_SCRIPT_SHORTCUT}\n`);
      return true;
    }
    if (health === "legacy") io.out(`${prefix}ok. ${RENEW_SHORTCUT}\n`);
    else io.out(`${prefix}${health === "intact" ? "ok" : health}\n`);
  } catch {
    emitStatePathRefusal(sink, "launcher-records", 1, "unavailable");
    io.out(`${prefix}unreadable\n`);
  }
  return false;
}

function isLauncherSubcommand(s: string): s is LauncherSubcommand {
  return s === "install" || s === "remove" || s === "status";
}

interface ResolvedDeps {
  readonly cwd: string;
  readonly homedir: () => string;
  readonly platform: () => NodeJS.Platform;
  readonly resolveExe: (env: EnvSource) => string;
  readonly resolveWindowsPowerShell: (env: EnvSource) => string;
  readonly stateDir: string;
}

interface InstallContext extends ResolvedDeps {
  readonly securityLogSink?: SecurityLogSink | undefined;
  readonly inspectionSink?: SecurityLogSink | undefined;
  readonly correlationId: string;
}

function defaultResolveWindowsPowerShell(env: EnvSource): string {
  return resolveWindowsPowerShellExecutable(env);
}

function resolveDeps(env: EnvSource, deps: LauncherCliDeps): ResolvedDeps {
  const cwd = deps.cwd ?? process.cwd();
  const homedirFn = deps.homedir ?? defaultHomedir;
  return {
    cwd,
    homedir: homedirFn,
    platform: deps.platform ?? ((): NodeJS.Platform => process.platform),
    resolveExe: deps.resolveExe ?? defaultResolveExe,
    resolveWindowsPowerShell: deps.resolveWindowsPowerShell ?? defaultResolveWindowsPowerShell,
    stateDir: deps.stateDir ?? defaultStateDir(cwd, env, homedirFn()),
  };
}

function windowsSystemFailureExit(
  error: unknown,
  io: CliIo,
  stateDir: string | undefined,
  factory: CliSecurityLogSinkFactory | undefined,
): number | undefined {
  const sink = stateDir === undefined ? undefined : createCliSecurityLogSink(stateDir, factory);
  if (!emitCliWindowsSystemFailure(error, sink, "launcher-install")) return undefined;
  io.err("keiko launcher: trusted Windows launch helper is unavailable.\n");
  return 1;
}

export function runLauncherCli(
  args: readonly string[],
  io: CliIo,
  env: EnvSource,
  deps: LauncherCliDeps = {},
): number | Promise<number> {
  const first = args[0];
  if (first === undefined || first === "--help" || first === "-h") {
    io.out(USAGE);
    return 0;
  }
  if (!isLauncherSubcommand(first)) {
    io.err(`keiko launcher: unknown subcommand: ${first}\n`);
    io.err(USAGE);
    return 2;
  }
  const rest = args.slice(1);
  const factory = deps.securityLogSinkFactory;
  let resolved: ResolvedDeps | undefined;
  try {
    // `resolveDeps` may throw `STATE_DIR_ESCAPE` (F4) when KEIKO_STATE_DIR resolves
    // outside the user's home — it MUST be inside the try/catch so the LauncherError
    // is converted to a `1` exit instead of an uncaught throw.
    const r = resolveDeps(env, deps);
    resolved = r;
    const result = dispatchLauncher(first, rest, io, env, r, factory);
    return result instanceof Promise
      ? result.catch((error: unknown) => reportLauncherFailure(error, io, r.stateDir, factory))
      : result;
  } catch (e) {
    return reportLauncherFailure(e, io, resolved?.stateDir, factory);
  }
}

function dispatchLauncher(
  command: LauncherSubcommand,
  args: readonly string[],
  io: CliIo,
  env: EnvSource,
  deps: ResolvedDeps,
  factory: CliSecurityLogSinkFactory | undefined,
): number | Promise<number> {
  const { stateDir, cwd } = deps;
  const home = deps.homedir();
  const correlationId = installLayoutOverrideEvidence(env)?.correlationId ?? randomUUID();
  const securityLogSink = createCliSecurityLogSink(stateDir, factory, correlationId);
  if (command === "install") {
    const inspectionSink = createShortcutControlLogSink(
      { stateDir, uiDataDir: shortcutUiDataDir(env) },
      home,
      factory,
      correlationId,
    );
    return dispatchInstall(args, io, env, {
      ...deps,
      securityLogSink,
      inspectionSink,
      correlationId,
    });
  }
  writeInstallLayoutOverrideEvidenceWithFactory(factory, stateDir, env);
  const records = {
    stateDir,
    homedir: home,
    securityLogSink,
    inspectionSink: createIndependentCliControlLogSink(stateDir, home, factory, correlationId),
  };
  return command === "remove" ? dispatchRemove(args, io, records, cwd) : cmdStatus(io, records);
}

function reportLauncherFailure(
  error: unknown,
  io: CliIo,
  stateDir: string | undefined,
  factory: CliSecurityLogSinkFactory | undefined,
): number {
  if (error instanceof LauncherError) {
    io.err(`${error.message}\n`);
    return 1;
  }
  const systemFailure = windowsSystemFailureExit(error, io, stateDir, factory);
  if (systemFailure !== undefined) return systemFailure;
  throw error;
}

function dispatchInstall(
  rest: readonly string[],
  io: CliIo,
  env: EnvSource,
  ctx: InstallContext,
): number | Promise<number> {
  const parsed = parseInstallArgs(rest);
  if (!parsed.ok) {
    io.err(`keiko launcher install: ${parsed.message}\n`);
    io.err(USAGE);
    return 2;
  }
  return cmdInstall(parsed.value, io, env, ctx);
}

function dispatchRemove(
  rest: readonly string[],
  io: CliIo,
  ctx: RecordedLaunchersContext,
  cwd: string,
): number | Promise<number> {
  const parsed = parseRemoveArgs(rest);
  if (!parsed.ok) {
    io.err(`keiko launcher remove: ${parsed.message}\n`);
    io.err(USAGE);
    return 2;
  }
  return cmdRemove(parsed.value, io, ctx, cwd);
}
