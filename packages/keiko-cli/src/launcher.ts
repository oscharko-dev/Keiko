// `keiko launcher` — generates a reversible, user-local OS shortcut that starts the local
// Keiko server in one user action. CLI-only surface; no UI route, no server change, no
// new runtime dependency. Per ADR-0024 D8 / D9 #125 checklist:
//
//   - No postinstall side effect; shortcut creation is explicitly user-invoked.
//   - No shell injection: the generated file content is built from a sanitized exec path
//     (allow-list regex in launcher-platforms.ts) and a validated integer port.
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
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir as defaultHomedir } from "node:os";
import { dirname, join } from "node:path";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import { resolveWindowsPowerShellExecutable } from "@oscharko-dev/keiko-security";
import type { CliIo } from "./runner.js";
import {
  LauncherError,
  launcherFor,
  validateExecPath,
  validatePort,
  windowsLauncherNeedsPowerShell,
  type LauncherContentInput,
  type Platform,
  type PlatformLauncher,
} from "./launcher-platforms.js";
import { assertRealpathContained } from "./launcher-paths.js";
import {
  classifyLauncherEntry,
  hashContent,
  loadState,
  removeEntry,
  saveState,
  upsertEntry,
  type LauncherStateEntry,
} from "./launcher-state.js";
import {
  resolveKeikoBinary,
  writeInstallLayoutOverrideEvidenceWithFactory,
} from "./install-layout.js";
import { resolveContainedStateDir } from "./state-paths.js";
import {
  createCliSecurityLogSink,
  createIndependentCliControlLogSink,
  emitCliWindowsSystemFailure,
  emitStatePathRefusal,
  type CliSecurityLogSinkFactory,
} from "./security-log.js";
import { safeForTerminal } from "./terminal-text.js";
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
  return validateExecPath(resolution.binPath);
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

// Atomic O_EXCL write: opens with O_WRONLY|O_CREAT|O_EXCL so we can never overwrite an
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
function writeAtomicExcl(target: string, content: string, mode: number): void {
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const nofollow = (fsConstants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | nofollow;
  let fd: number;
  try {
    fd = openSync(target, flags, mode);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      throw new LauncherError(
        "TARGET_EXISTS",
        `keiko launcher: ${target} appeared between the pre-flight existsSync check and the O_EXCL open. Refusing to overwrite (TOCTOU defense).`,
      );
    }
    throw e;
  }
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
  // Some platforms ignore the mode passed to open() when O_CREAT files exist; we set
  // it explicitly here so the macOS .command script is executable.
  try {
    chmodSync(target, mode);
  } catch {
    // best-effort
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
  readonly contentInput: LauncherContentInput;
  readonly fileMode: number;
}

function buildInstallPlan(
  launcher: PlatformLauncher,
  homedir: string,
  args: InstallArgs,
  exe: string,
  env: EnvSource,
  resolveWindowsPowerShell: (env: EnvSource) => string,
): InstallPlan {
  const approvedDir = launcher.installDirFor(homedir);
  const targetPath = join(approvedDir, launcher.safeFileName());
  const contentInput: LauncherContentInput = {
    exe,
    port: args.port,
    ...(launcher.id === "win32" && windowsLauncherNeedsPowerShell(exe)
      ? {
          windowsPowerShellPath: resolveWindowsPowerShell(env),
        }
      : {}),
  };
  const content = launcher.generateContent(contentInput);
  return {
    platform: launcher.id,
    approvedDir,
    targetPath,
    content,
    contentInput,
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

function handleExistingTarget(
  plan: InstallPlan,
  stateDir: string,
  homedir: string,
  io: CliIo,
  securityLogSink: SecurityLogSink | undefined,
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
  const loadOpts = { homedir, onWarn: ioWarn(io), securityLogSink };
  saveState(stateDir, upsertEntry(loadState(stateDir, loadOpts), planToEntry(plan)));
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

function cmdInstall(
  args: InstallArgs,
  io: CliIo,
  env: EnvSource,
  deps: Required<Pick<LauncherCliDeps, "homedir" | "platform">> & {
    readonly resolveExe: (env: EnvSource) => string;
    readonly resolveWindowsPowerShell: (env: EnvSource) => string;
    readonly stateDir: string;
    readonly securityLogSink?: SecurityLogSink | undefined;
    readonly inspectionSink?: SecurityLogSink | undefined;
  },
): number {
  const launcher = launcherFor(deps.platform());
  const exe = deps.resolveExe(env);
  const home = deps.homedir();
  const plan = buildInstallPlan(launcher, home, args, exe, env, deps.resolveWindowsPowerShell);
  assertRealpathContained(plan.approvedDir, plan.targetPath);
  if (args.dryRun || args.explain) {
    io.out(describePlan(plan, args.explain));
    if (args.dryRun) io.out("(dry run — no file written.)\n");
    return 0;
  }
  mkdirSync(plan.approvedDir, { recursive: true, mode: 0o755 });
  assertApprovedDirNotSymlink(plan.approvedDir);
  assertTargetNotSymlink(plan.targetPath);
  if (existsSync(plan.targetPath)) {
    return handleExistingTarget(
      plan,
      deps.stateDir,
      home,
      io,
      deps.securityLogSink,
      deps.inspectionSink,
    );
  }
  writeAtomicExcl(plan.targetPath, plan.content, plan.fileMode);
  const loadOpts = { homedir: home, onWarn: ioWarn(io), securityLogSink: deps.securityLogSink };
  saveState(deps.stateDir, upsertEntry(loadState(deps.stateDir, loadOpts), planToEntry(plan)));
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
    io.out(`missing: ${safeForTerminal(entry.path)} (already gone — state cleared)\n`);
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

// Shared launcher-shortcut removal used by both `keiko launcher remove` and
// `keiko uninstall`. Loads the home-contained launcher state, content-hash-verifies
// every recorded shortcut before unlinking (refusing any file whose content no longer
// matches what Keiko generated), and persists the pruned state. When `dryRun` is true
// it reports `would-delete` without touching the filesystem or the state file. The
// returned counts let `uninstall` fold launcher refusals into its overall exit code.
export function removeLauncherShortcuts(
  io: CliIo,
  deps: {
    readonly stateDir: string;
    readonly homedir: string;
    readonly dryRun: boolean;
    readonly securityLogSink?: SecurityLogSink | undefined;
    readonly inspectionSink?: SecurityLogSink | undefined;
  },
): RemoveLauncherResult {
  const state = loadState(deps.stateDir, {
    homedir: deps.homedir,
    onWarn: ioWarn(io),
    securityLogSink: deps.securityLogSink,
  });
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

function cmdRemove(args: RemoveArgs, io: CliIo, deps: RecordedLaunchersContext): number {
  const result = removeLauncherShortcuts(io, {
    stateDir: deps.stateDir,
    homedir: deps.homedir,
    dryRun: args.dryRun || args.explain,
    securityLogSink: deps.securityLogSink,
    inspectionSink: deps.inspectionSink,
  });
  return result.refused > 0 ? 1 : 0;
}

function cmdStatus(io: CliIo, deps: RecordedLaunchersContext): number {
  // F2 — loadState filters out-of-bounds entries before the shortcut check.
  const state = loadState(deps.stateDir, {
    homedir: deps.homedir,
    onWarn: ioWarn(io),
    securityLogSink: deps.securityLogSink,
  });
  if (state.entries.length === 0) {
    io.out("Keiko launcher: no shortcuts recorded.\n");
    return 0;
  }
  for (const entry of state.entries) {
    let status: "ok" | "missing" | "modified" | "unreadable";
    try {
      const health = classifyLauncherEntry(entry);
      status = health === "intact" ? "ok" : health;
    } catch {
      emitStatePathRefusal(deps.inspectionSink, "launcher-records", 1, "unavailable");
      status = "unreadable";
    }
    io.out(`${safeForTerminal(entry.path)}\t${status}\n`);
  }
  return 0;
}

function isLauncherSubcommand(s: string): s is LauncherSubcommand {
  return s === "install" || s === "remove" || s === "status";
}

interface ResolvedDeps {
  readonly homedir: () => string;
  readonly platform: () => NodeJS.Platform;
  readonly resolveExe: (env: EnvSource) => string;
  readonly resolveWindowsPowerShell: (env: EnvSource) => string;
  readonly stateDir: string;
}

function defaultResolveWindowsPowerShell(env: EnvSource): string {
  return resolveWindowsPowerShellExecutable(env);
}

function resolveDeps(env: EnvSource, deps: LauncherCliDeps): ResolvedDeps {
  const cwd = deps.cwd ?? process.cwd();
  const homedirFn = deps.homedir ?? defaultHomedir;
  return {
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
): number {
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
    writeInstallLayoutOverrideEvidenceWithFactory(factory, r.stateDir, env);
    const home = r.homedir();
    const correlationId = randomUUID();
    const securityLogSink = createCliSecurityLogSink(r.stateDir, factory, correlationId);
    const inspectionSink = createIndependentCliControlLogSink(
      r.stateDir,
      home,
      factory,
      correlationId,
    );
    const records = { stateDir: r.stateDir, homedir: home, securityLogSink, inspectionSink };
    const handlers: Readonly<Record<LauncherSubcommand, () => number>> = {
      install: () => dispatchInstall(rest, io, env, { ...r, securityLogSink, inspectionSink }),
      remove: () => dispatchRemove(rest, io, records),
      status: () => cmdStatus(io, records),
    };
    return handlers[first]();
  } catch (e) {
    if (e instanceof LauncherError) {
      io.err(`${e.message}\n`);
      return 1;
    }
    const systemFailure = windowsSystemFailureExit(e, io, resolved?.stateDir, factory);
    if (systemFailure !== undefined) return systemFailure;
    throw e;
  }
}

function dispatchInstall(
  rest: readonly string[],
  io: CliIo,
  env: EnvSource,
  ctx: Required<Pick<LauncherCliDeps, "homedir" | "platform">> & {
    readonly resolveExe: (env: EnvSource) => string;
    readonly resolveWindowsPowerShell: (env: EnvSource) => string;
    readonly stateDir: string;
    readonly securityLogSink?: SecurityLogSink | undefined;
    readonly inspectionSink?: SecurityLogSink | undefined;
  },
): number {
  const parsed = parseInstallArgs(rest);
  if (!parsed.ok) {
    io.err(`keiko launcher install: ${parsed.message}\n`);
    io.err(USAGE);
    return 2;
  }
  return cmdInstall(parsed.value, io, env, ctx);
}

function dispatchRemove(rest: readonly string[], io: CliIo, ctx: RecordedLaunchersContext): number {
  const parsed = parseRemoveArgs(rest);
  if (!parsed.ok) {
    io.err(`keiko launcher remove: ${parsed.message}\n`);
    io.err(USAGE);
    return 2;
  }
  return cmdRemove(parsed.value, io, ctx);
}
