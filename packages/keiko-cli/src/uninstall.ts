import {
  maintainWindowsUndo,
  WINDOWS_UNDO_FOLDER,
  windowsUndoOfOwnFolder,
  type WindowsUndoMaintenance,
} from "./undo-maintenance.js";
import { withUiLifecycleGuard } from "./ui-lifecycle-guard.js";
import { nativeUiGenerationReaped } from "./native-ui-reap.js";
// `keiko uninstall` — reverses the runtime artifacts Keiko creates on a machine so a
// user can clean their device and reinstall a clean version. CLI-only surface; no UI
// route, no server change, no new runtime dependency.
//
// SCOPE BOUNDARY (deliberate, see PR rationale): Keiko never removes its own installed
// npm package. A running Node process cannot reliably delete the package files it is
// executing from, and the deterministic-first architecture avoids shelling into a
// package manager. `uninstall` therefore reverses only Keiko-OWNED runtime artifacts
// and prints the exact package-manager command to remove the package itself — the same
// guidance `keiko doctor` already gives. The artifacts reversed are:
//
//   1. Launcher OS shortcuts — delegated to `removeLauncherShortcuts`, which
//      content-hash-verifies each recorded shortcut and refuses any foreign/modified
//      file (home-contained; never deletes a file Keiko did not generate).
//   2. `keiko:start` / `keiko:stop` scripts in the project `package.json` — removed
//      ONLY when their value exactly matches what `keiko init` writes, so a
//      user-customized script is never clobbered.
//   3. The `.keiko/` state directory — every artifact the allowlisted runtime-state
//      manifest (`state-paths.ts`, Issue #1321) recognizes is removed: lifecycle/launcher
//      files, the UI / Memory / Local-Knowledge databases and their WAL/SHM sidecars,
//      Evidence and Quality-Intelligence records, and the sealed credential vaults. An
//      unrecognized customer file and any symlink are left in place; a directory (and the
//      state root) is removed only once no such entry survives beneath it. Nothing
//      recursively deletes an arbitrary directory or follows a symlink out of `.keiko`.
//   4. For attested portable-managed installs, `--state` also removes the managed install
//      tree and its user-local registration artifact, but only after attesting the
//      recorded install root and refusing any symlink, unknown entry, or tampered
//      registration artifact.
//
// With no scope flag every step runs; `--state` / `--launchers` / `--scripts` narrow
// it. `--dry-run` reports `would-...` without changing anything.

import { existsSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { homedir as defaultHomedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  activityLogErrorKindOr,
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import {
  emitSecurityLogEvent,
  securityErrorKind,
  type SecurityLogSink,
} from "@oscharko-dev/keiko-security";
import {
  cliControlStateConflictsWithTarget,
  cliTargetIdentitySha256,
  resolveCliControlStateDir,
} from "./cli-control-state.js";
import type { CliIo } from "./runner.js";
import { keepPackageManifestMark, parsePackageManifestJson } from "./package-manifest-json.js";
import { LauncherError } from "./launcher-platforms.js";
import { safeForTerminal } from "./terminal-text.js";
import { prepareLauncherShortcutRemoval } from "./launcher.js";
import {
  KEIKO_START_SCRIPT,
  KEIKO_STOP_SCRIPT,
  detectPackageJsonIndent,
  stringifyPackageJson,
  writePackageJsonAtomically,
} from "./init.js";
import {
  installLayoutOverrideEvidence,
  localPackageRoot,
  writeInstallLayoutOverrideEvidenceWithFactory,
} from "./install-layout.js";
import {
  applyManagedRemoval,
  planManagedRemoval,
  type ManagedRemovalContext,
  type ManagedRemovalDeps,
  type ManagedRemovalPlanResult,
  type ManagedRemovalResult,
} from "./uninstall-managed-removal.js";
import { isPortableInstallRegistrationCorrupt } from "./portable-registration.js";
import {
  reportWindowsGatewayServiceRetention,
  type GatewayServiceRetention,
} from "./uninstall-gateway-service.js";
import {
  classifyPid,
  defaultIsProcessAlive,
  inspectStateRoot,
  isInsidePath,
  MEMORY_KEY_RELATIVE_PATH,
  resolveStateDir,
  scanRuntimeState,
  type RetainedNode,
  type RuntimeStateNode,
  type RuntimeStateScan,
  type StateRootInspection,
  type PidClassification,
} from "./state-paths.js";
import { createCliSecurityLogSink, type CliSecurityLogSinkFactory } from "./security-log.js";
import { terminateUiProcess, type WindowsTreeKill } from "./ui-process-stop.js";

const USAGE = `Usage:
  keiko uninstall [--state] [--launchers] [--scripts] [--state-dir PATH]
                  [--package PATH] [--force] [--dry-run]

Reverses the runtime artifacts Keiko creates on this machine:
  --launchers  remove the user-local OS shortcut(s) (\`keiko launcher install\`)
  --scripts    remove the keiko:start / keiko:stop scripts from package.json
  --state      remove private Windows Undo runs and Keiko-owned runtime state under .keiko:
               lifecycle/launcher files, UI / Memory / Local-Knowledge databases and sidecars,
               Evidence and Quality-Intelligence records, the sealed credential vaults,
               and any attested portable-managed install + user-local registration

With no scope flag, all three are removed. An unknown (non-Keiko) file under .keiko and any
symlink are always left in place, and the state directory is removed only once nothing of
yours remains. The installed npm package itself is left in place; the command prints the
package-manager step to remove it. \`--force\` stops a running UI before removing state;
\`--dry-run\` shows what would be removed. Filesystem unlinking does not guarantee secure
erasure of SSD-backed data.
`;

const KEIKO_SCRIPTS: Readonly<Record<string, string>> = {
  "keiko:start": KEIKO_START_SCRIPT,
  "keiko:stop": KEIKO_STOP_SCRIPT,
};

interface UninstallScopes {
  readonly state: boolean;
  readonly launchers: boolean;
  readonly scripts: boolean;
}

interface UninstallOptions {
  readonly scopes: UninstallScopes;
  readonly packagePath: string;
  readonly stateDirArg: string | undefined;
  readonly dryRun: boolean;
  readonly force: boolean;
}

export interface UninstallCliDeps {
  readonly cwd?: string | undefined;
  readonly homedir?: () => string;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly killProcess?: (pid: number, signal?: NodeJS.Signals | 0) => void;
  // #KEIKO-0422: injected so tests can drive the post-stop wait deterministically.
  readonly sleep?: (ms: number) => Promise<void>;
  readonly platform?: (() => NodeJS.Platform) | undefined;
  readonly killWindowsTree?: WindowsTreeKill | undefined;
  readonly processEnv?: NodeJS.ProcessEnv | undefined;
  readonly securityLogSinkFactory?: CliSecurityLogSinkFactory | undefined;
  readonly activityStateDir?: string | undefined;
  readonly verifyLaunchIdentity?: ((pid: number, launchId: string) => boolean) | undefined;
  /** Where this command runs from; the process's own values unless a test names others. */
  readonly execPath?: string | undefined;
  readonly argv1?: string | undefined;
  readonly pid?: number | undefined;
  /** Test seams of the managed-install removal: the helper start and the entry removal. */
  readonly managedRemoval?: Pick<ManagedRemovalDeps, "helper" | "unlink" | "rmdir"> | undefined;
}

interface RawUninstallArgs {
  state: boolean;
  launchers: boolean;
  scripts: boolean;
  stateDirArg: string | undefined;
  packageArg: string | undefined;
  dryRun: boolean;
  force: boolean;
}

function readFlagValue(args: readonly string[], index: number): string | null {
  const value = args[index + 1];
  return value === undefined || value.startsWith("--") ? null : value;
}

function applyValuedFlag(raw: RawUninstallArgs, arg: string, value: string): void {
  if (arg === "--state-dir") raw.stateDirArg = value;
  else raw.packageArg = value;
}

function applyBooleanFlag(raw: RawUninstallArgs, arg: string): boolean {
  switch (arg) {
    case "--state":
      raw.state = true;
      return true;
    case "--launchers":
      raw.launchers = true;
      return true;
    case "--scripts":
      raw.scripts = true;
      return true;
    case "--dry-run":
      raw.dryRun = true;
      return true;
    case "--force":
      raw.force = true;
      return true;
    default:
      return false;
  }
}

function parseUninstallArgs(
  args: readonly string[],
  cwd: string,
): UninstallOptions | "help" | null {
  const raw: RawUninstallArgs = {
    state: false,
    launchers: false,
    scripts: false,
    stateDirArg: undefined,
    packageArg: undefined,
    dryRun: false,
    force: false,
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) return null;
    if (arg === "--help" || arg === "-h") return "help";
    if (applyBooleanFlag(raw, arg)) continue;
    if (arg === "--state-dir" || arg === "--package") {
      const value = readFlagValue(args, i);
      if (value === null) return null;
      applyValuedFlag(raw, arg, value);
      i += 1;
      continue;
    }
    return null;
  }
  return finalizeOptions(raw, cwd);
}

function finalizeOptions(raw: RawUninstallArgs, cwd: string): UninstallOptions {
  const anyScope = raw.state || raw.launchers || raw.scripts;
  return {
    scopes: anyScope
      ? { state: raw.state, launchers: raw.launchers, scripts: raw.scripts }
      : { state: true, launchers: true, scripts: true },
    packagePath:
      raw.packageArg === undefined ? resolve(cwd, "package.json") : resolve(cwd, raw.packageArg),
    stateDirArg: raw.stateDirArg,
    dryRun: raw.dryRun,
    force: raw.force,
  };
}

interface ResolvedDeps {
  readonly cwd: string;
  readonly homedir: () => string;
  readonly isProcessAlive: (pid: number) => boolean;
  readonly killProcess: (pid: number, signal?: NodeJS.Signals | 0) => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly platform: NodeJS.Platform;
  readonly killWindowsTree?: WindowsTreeKill | undefined;
  readonly processEnv?: NodeJS.ProcessEnv | undefined;
  readonly verifyLaunchIdentity?: ((pid: number, launchId: string) => boolean) | undefined;
  readonly managedRemoval: ManagedRemovalDeps;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolveWait) => setTimeout(resolveWait, ms));
}

function resolveManagedRemovalDeps(
  deps: UninstallCliDeps,
  platform: NodeJS.Platform,
  cwd: string,
): ManagedRemovalDeps {
  return {
    platform,
    execPath: deps.execPath ?? process.execPath,
    argv1: deps.argv1 ?? process.argv[1],
    cwd,
    pid: deps.pid ?? process.pid,
    helper: deps.managedRemoval?.helper,
    unlink: deps.managedRemoval?.unlink,
    rmdir: deps.managedRemoval?.rmdir,
  };
}

function resolveDeps(deps: UninstallCliDeps): ResolvedDeps {
  const platform = deps.platform?.() ?? process.platform;
  const cwd = deps.cwd ?? process.cwd();
  return {
    managedRemoval: resolveManagedRemovalDeps(deps, platform, cwd),
    cwd,
    homedir: deps.homedir ?? defaultHomedir,
    isProcessAlive: deps.isProcessAlive ?? defaultIsProcessAlive,
    killProcess: deps.killProcess ?? process.kill.bind(process),
    sleep: deps.sleep ?? defaultSleep,
    platform,
    killWindowsTree: deps.killWindowsTree,
    processEnv: deps.processEnv,
    verifyLaunchIdentity: deps.verifyLaunchIdentity,
  };
}

const SERVER_STOP_BUDGET_MS = 10_000;

// Returns "ok" to proceed, or "refused" when state removal is requested while the UI is
// running and `--force` was not given (removing live state would orphan the process).
// #KEIKO-0422 / #3351: after a graceful stop request (sentinel + SIGTERM on POSIX; sentinel
// only on Windows), wait (bounded) for the process to exit before returning "ok" — a UI
// still checkpointing SQLite WAL / rewriting ui.log/ui.pid while the uninstaller unlinks
// would leave a half-removed install and trigger ENOTEMPTY at rmdirSync. Windows `--force`
// escalates with the shared tree-kill helper; POSIX still refuses after the budget rather
// than SIGKILL, matching the pre-#3351 uninstall contract.
async function ensureServerStoppable(
  opts: UninstallOptions,
  io: CliIo,
  deps: ResolvedDeps,
  stateDir: string,
  securityLogSink: SecurityLogSink | undefined,
): Promise<"ok" | "refused"> {
  if (!opts.scopes.state) return "ok";
  const probe = classifyPid(join(stateDir, "ui.pid"), deps.isProcessAlive);
  if (refuseUncertainUiTracking(stateDir, probe, io)) return "refused";
  if (probe.state !== "running" || probe.pid === undefined) return "ok";
  if (!opts.force) {
    io.err(
      `keiko uninstall: the Keiko UI is running (pid ${String(probe.pid)}). Run \`keiko stop\` first, or re-run with --force to stop it.\n`,
    );
    return "refused";
  }
  if (opts.dryRun) {
    io.out(`would-stop: Keiko UI (pid ${String(probe.pid)})\n`);
    return "ok";
  }
  io.out(`Stopping Keiko UI (pid ${String(probe.pid)}) ...\n`);
  const outcome = await terminateUiProcess({
    pid: probe.pid,
    stateDir,
    stopTimeoutMs: SERVER_STOP_BUDGET_MS,
    platform: deps.platform,
    sleep: deps.sleep,
    isProcessAlive: deps.isProcessAlive,
    killProcess: deps.killProcess,
    killWindowsTree: deps.killWindowsTree,
    processEnv: deps.processEnv,
    securityLogSink,
    escalate: deps.platform === "win32",
    launchId: probe.launchId,
    verifyLaunchIdentity: deps.verifyLaunchIdentity,
  });
  if (!outcome.confirmed) {
    io.err(
      `keiko uninstall: Keiko UI (pid ${String(probe.pid)}) did not stop within the wait budget; state was not removed.\n`,
    );
    return "refused";
  }
  return "ok";
}

function refuseUncertainUiTracking(stateDir: string, probe: PidClassification, io: CliIo): boolean {
  if (
    probe.state === "starting" ||
    probe.state === "unknown" ||
    nativeTrackingHeld(stateDir, probe)
  ) {
    io.err("keiko uninstall: UI lifecycle ownership is uncertain; state was not removed.\n");
    return true;
  }
  return false;
}

function nativeTrackingHeld(stateDir: string, record: PidClassification): boolean {
  return (
    record.nativeAppRuntime === true &&
    record.state === "stale" &&
    (record.pid === undefined ||
      !nativeUiGenerationReaped(stateDir, { pid: record.pid, launchId: record.launchId }))
  );
}

function prepareLaunchersStep(
  opts: UninstallOptions,
  io: CliIo,
  deps: ResolvedDeps,
  stateDir: string,
  securityLogSink: SecurityLogSink | undefined,
): () => number {
  if (!opts.scopes.launchers) return () => 0;
  const remove = prepareLauncherShortcutRemoval(io, {
    stateDir,
    securityLogSink,
    homedir: deps.homedir(),
    dryRun: opts.dryRun,
  });
  return () => remove().refused;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class UninstallPackageReadError extends Error {
  constructor(packagePath: string, options: ErrorOptions) {
    super(`package.json at ${packagePath} is not readable; no scripts were changed.`, options);
    this.name = "UninstallPackageReadError";
  }
}

class UninstallPackageParseError extends Error {
  constructor(packagePath: string, options: ErrorOptions) {
    super(`package.json at ${packagePath} is not valid JSON; no scripts were changed.`, options);
    this.name = "UninstallPackageParseError";
  }
}

interface KeikoScriptPrunePlan {
  readonly next: Record<string, unknown>;
  readonly removeNames: readonly string[];
  readonly retainNames: readonly string[];
}

function planKeikoScriptPruning(scripts: Record<string, unknown>): KeikoScriptPrunePlan {
  const removeNames: string[] = [];
  const retainNames: string[] = [];
  for (const [name, expected] of Object.entries(KEIKO_SCRIPTS)) {
    if (!(name in scripts)) continue;
    if (scripts[name] !== expected) {
      retainNames.push(name);
      continue;
    }
    removeNames.push(name);
  }
  const removalSet = new Set(removeNames);
  const next = Object.fromEntries(Object.entries(scripts).filter(([key]) => !removalSet.has(key)));
  return { next, removeNames, retainNames };
}

type PreparedScriptsStep =
  | { readonly kind: "disabled" }
  | { readonly kind: "missing"; readonly packagePath: string }
  | { readonly kind: "empty" }
  | {
      readonly kind: "ready";
      readonly packagePath: string;
      readonly content: string;
      readonly removeNames: readonly string[];
      readonly retainNames: readonly string[];
    };

function prepareScriptsStep(opts: UninstallOptions): PreparedScriptsStep {
  if (!opts.scopes.scripts) return { kind: "disabled" };
  if (!existsSync(opts.packagePath)) {
    return { kind: "missing", packagePath: opts.packagePath };
  }
  // KEIKO-0752: read RAW so we can detect the file's own indentation before we parse it,
  // then re-serialize with the SAME indent init.ts uses when it originally wrote scripts.
  // Previously we hardcoded `null, 2` and clobbered every non-two-space file — a
  // four-space or tab-indented package.json was silently reformatted whole even though
  // uninstall's own scope is `keiko:start` / `keiko:stop` only.
  let raw: string;
  try {
    raw = readFileSync(opts.packagePath, "utf8");
  } catch (error) {
    throw new UninstallPackageReadError(opts.packagePath, { cause: error });
  }
  let pkg: unknown;
  try {
    pkg = parsePackageManifestJson(raw);
  } catch (error) {
    throw new UninstallPackageParseError(opts.packagePath, { cause: error });
  }
  const scripts = isRecord(pkg) ? pkg.scripts : undefined;
  if (!isRecord(pkg) || !isRecord(scripts)) {
    return { kind: "empty" };
  }
  const plan = planKeikoScriptPruning(scripts);
  return {
    kind: "ready",
    packagePath: opts.packagePath,
    content: keepPackageManifestMark(
      raw,
      stringifyPackageJson({ ...pkg, scripts: plan.next }, detectPackageJsonIndent(raw)),
    ),
    removeNames: plan.removeNames,
    retainNames: plan.retainNames,
  };
}

function applyScriptsStep(plan: PreparedScriptsStep, io: CliIo, dryRun: boolean): number {
  if (plan.kind === "disabled") return 0;
  if (plan.kind === "missing") {
    io.out(`scripts: package.json not found at ${plan.packagePath} (nothing to remove)\n`);
    return 0;
  }
  if (plan.kind === "empty") {
    io.out("scripts: no keiko:start / keiko:stop scripts found.\n");
    return 0;
  }
  for (const name of plan.retainNames) {
    io.out(`kept: ${name} (customized — not the script keiko init writes)\n`);
  }
  if (plan.removeNames.length > 0 && !dryRun) {
    // #2906: the shared temp-file-plus-rename writer prevents a failed write from truncating the
    // manifest. Preparation already proved the selected package is readable and valid JSON.
    writePackageJsonAtomically(plan.packagePath, plan.content);
  }
  for (const name of plan.removeNames) {
    io.out(`${dryRun ? "would-remove" : "removed"}: package.json script ${name}\n`);
  }
  return plan.removeNames.length;
}

function stateFileRemovalOrder(files: readonly RuntimeStateNode[]): readonly RuntimeStateNode[] {
  const key = files.find(({ relPath }) => relPath === MEMORY_KEY_RELATIVE_PATH);
  if (key === undefined) return files;
  const folder = dirname(key.absPath);
  const afterMemory = files.reduce(
    (end, { absPath }, index) => (isInsidePath(folder, absPath) ? index + 1 : end),
    0,
  );
  return [
    ...files.slice(0, afterMemory).filter((file) => file !== key),
    key,
    ...files.slice(afterMemory),
  ];
}

// Issue #1321: remove every Keiko-owned sensitive runtime artifact under the state dir,
// not only the three lifecycle/launcher files. The set is the allowlisted manifest in
// `state-paths.ts` (UI/Memory/Knowledge DBs + sidecars, Evidence/QI records, the sealed
// credential vaults, config, logs). Anything the manifest does not recognize — an unknown
// customer file or a symlink — is reported and left in place, and a directory is removed
// only when no such retained entry survives beneath it. Content-free: paths only.
function removeOwnedFiles(
  scan: RuntimeStateScan,
  io: CliIo,
  dryRun: boolean,
  held: ReadonlySet<string>,
): void {
  // The scan retains the key when it finds retained files in Memory. The remaining files in
  // that folder are unlinked before the key, so a failed unlink leaves the key in place.
  for (const file of stateFileRemovalOrder(scan.files)) {
    if (held.has(file.absPath)) continue;
    if (dryRun) {
      io.out(`would-remove: ${safeForTerminal(file.absPath)}\n`);
      continue;
    }
    unlinkSync(file.absPath);
    io.out(`removed: ${safeForTerminal(file.absPath)}\n`);
  }
}

function retainedReasonLabel(reason: RetainedNode["reason"]): string {
  if (reason === "symlink") return "symlink — not followed";
  if (reason === "hardlink") return "hardlink — not modified or removed";
  if (reason === "database-key") return "the key for what stays in the memory folder";
  return "not a recognized Keiko artifact";
}

function reportRetained(scan: RuntimeStateScan, io: CliIo): void {
  for (const entry of scan.retained) {
    const why = retainedReasonLabel(entry.reason);
    io.out(`kept: ${safeForTerminal(entry.absPath)} (${why})\n`);
  }
}

// Owned directories are visited deepest-first (the scan lists them shallowest-first). A
// directory is removed only when no retained entry lives beneath it, so an unknown file or
// a refused symlink anywhere inside keeps the whole chain up to the state root in place.
function removeOwnedDirectories(
  scan: RuntimeStateScan,
  io: CliIo,
  dryRun: boolean,
  held: ReadonlySet<string>,
): void {
  for (const dir of [...scan.directories].reverse()) {
    if (scan.retained.some((entry) => isInsidePath(dir.absPath, entry.absPath))) continue;
    if ([...held].some((path) => isInsidePath(dir.absPath, path))) continue;
    if (dryRun) {
      io.out(`would-remove: ${safeForTerminal(dir.absPath)}\n`);
      continue;
    }
    rmdirSync(dir.absPath);
    io.out(`removed: ${safeForTerminal(dir.absPath)}\n`);
  }
}

function finalizeStateDir(
  scan: RuntimeStateScan,
  stateDir: string,
  io: CliIo,
  dryRun: boolean,
  held: ReadonlySet<string>,
): void {
  if (held.size > 0) {
    io.out(`state: ${stateDir} is removed by the helper when this command ends\n`);
    return;
  }
  if (scan.retained.length === 0) {
    if (dryRun) io.out(`would-remove: ${stateDir} (empty after removals)\n`);
    else {
      rmdirSync(stateDir);
      io.out(`removed: ${stateDir}\n`);
    }
    return;
  }
  const topLevel = new Set(
    scan.retained.map((entry) => entry.relPath.split(/[\\/]/)[0] ?? entry.relPath),
  );
  const count = topLevel.size;
  io.out(
    `kept: ${stateDir} (still contains ${String(count)} entr${count === 1 ? "y" : "ies"} Keiko left in place)\n`,
  );
}

type StateRemovalDisposition =
  | "not-selected"
  | "absent"
  | "removed"
  | "retained"
  | "would-remove"
  | "would-retain"
  | "handed-off";

interface StateRemovalOutcome {
  readonly disposition: StateRemovalDisposition;
  readonly ownedFileCount: number;
  readonly retainedCount: number;
  /** The top-level names of what stays in place, for the closing line. */
  readonly retainedNames: readonly string[];
}

function stateRemovalDisposition(
  dryRun: boolean,
  retained: boolean,
  handedOff: boolean,
): StateRemovalDisposition {
  if (handedOff) return "handed-off";
  if (dryRun) return retained ? "would-retain" : "would-remove";
  return retained ? "retained" : "removed";
}

// `held` names state files that stay until the end because a helper removes them last: the
// registration and the journal keep an installation registered, and resumable, until its last file
// is gone. Both are state-root files, outside the Memory directory.
function removeStateStep(
  opts: UninstallOptions,
  io: CliIo,
  stateDir: string,
  held: ReadonlySet<string> = new Set(),
): StateRemovalOutcome {
  if (!opts.scopes.state) {
    return { disposition: "not-selected", ownedFileCount: 0, retainedCount: 0, retainedNames: [] };
  }
  if (!existsSync(stateDir)) {
    io.out(`state: ${stateDir} not found (nothing to remove)\n`);
    return { disposition: "absent", ownedFileCount: 0, retainedCount: 0, retainedNames: [] };
  }
  const scan = scanRuntimeState(stateDir);
  removeOwnedFiles(scan, io, opts.dryRun, held);
  reportRetained(scan, io);
  removeOwnedDirectories(scan, io, opts.dryRun, held);
  finalizeStateDir(scan, stateDir, io, opts.dryRun, held);
  const retained = scan.retained.length > 0;
  return {
    disposition: stateRemovalDisposition(opts.dryRun, retained, held.size > 0),
    ownedFileCount: scan.files.length,
    retainedCount: scan.retained.length,
    retainedNames: [
      ...new Set(scan.retained.map((entry) => entry.relPath.split(/[\\/]/)[0] ?? entry.relPath)),
    ],
  };
}

function refuseUnsafeStateRoot(
  opts: UninstallOptions,
  io: CliIo,
  root: StateRootInspection,
): boolean {
  if (!opts.scopes.state && !opts.scopes.launchers) return false;
  if (root.status === "symlink") {
    io.err(`keiko uninstall: refusing to use symlinked state directory: ${root.absPath}\n`);
    return true;
  }
  if (root.status === "not-directory") {
    io.err(`keiko uninstall: refusing to use non-directory state path: ${root.absPath}\n`);
    return true;
  }
  return false;
}

function printPackageGuidance(io: CliIo, deps: ResolvedDeps, desktopInstall: boolean): void {
  // A desktop (portable-managed) installation removes its own package; npm has nothing to remove.
  if (desktopInstall) return;
  const localInstalled = existsSync(localPackageRoot(deps.cwd));
  io.out("\nKeiko runtime artifacts processed. To remove the package itself, run:\n");
  if (localInstalled) {
    io.out("  npm uninstall @oscharko-dev/keiko        (local install in this project)\n");
    io.out("  npm uninstall -g @oscharko-dev/keiko     (if also installed globally)\n");
  } else {
    io.out("  npm uninstall -g @oscharko-dev/keiko     (global install)\n");
    io.out("  npm uninstall @oscharko-dev/keiko        (if installed locally in a project)\n");
  }
  io.out("  yarn remove @oscharko-dev/keiko  •  pnpm remove @oscharko-dev/keiko  (yarn / pnpm)\n");
}

// PR-review follow-up (Codex threads 3771181236 + 3771256642): refuse destructive uninstall
// when the portable registration file exists but is corrupt AND state removal is actually
// selected. A scripts-only or launchers-only uninstall must not read
// portable-install-state.json since it would not touch it. Extracted so runUninstallCli
// stays under the repo-wide cyclomatic-complexity ceiling.
function refuseStateRemovalOnCorruptRegistration(
  opts: UninstallOptions,
  io: CliIo,
  stateDir: string,
  securityLogSink: SecurityLogSink | undefined,
): boolean {
  if (!opts.scopes.state) return false;
  if (!isPortableInstallRegistrationCorrupt(stateDir, securityLogSink)) return false;
  io.err(
    "keiko uninstall: refusing to proceed — portable install registration is corrupt. " +
      "Repair or remove the file at .keiko/portable-install-state.json before retrying.\n",
  );
  return true;
}

// Consolidates the pre-run refusal checks so runUninstallCli stays under the repo-wide
// cyclomatic-complexity ceiling: unsafe state-root (symlink / non-directory) and corrupt
// portable registration (only when state removal is selected) are both fail-closed guards.
interface UninstallPreflight {
  readonly refused: boolean;
  readonly stateRoot?: StateRootInspection;
}

function uninstallPreflight(
  opts: UninstallOptions,
  io: CliIo,
  stateDir: string,
  securityLogSink: SecurityLogSink | undefined,
): UninstallPreflight {
  // PR-review follow-up (Codex thread 3771542616): only inspect the state directory when
  // a scope that actually touches it is selected. --scripts alone must not lstat an
  // unrelated state dir; an EACCES/EIO on that path would otherwise abort the scripts
  // uninstall for no reason.
  const stateRoot =
    opts.scopes.state || opts.scopes.launchers ? inspectStateRoot(stateDir) : undefined;
  if (stateRoot !== undefined && refuseUnsafeStateRoot(opts, io, stateRoot)) {
    return { refused: true, stateRoot };
  }
  if (refuseStateRemovalOnCorruptRegistration(opts, io, stateDir, securityLogSink)) {
    return stateRoot === undefined ? { refused: true } : { refused: true, stateRoot };
  }
  return stateRoot === undefined ? { refused: false } : { refused: false, stateRoot };
}

type PreparedUninstallActivity =
  | {
      readonly kind: "ready";
      readonly sink: SecurityLogSink | undefined;
      readonly activityStateDir: string;
      readonly correlationId: string | undefined;
      readonly targetSha256: string;
      readonly packageTargetSha256: string;
    }
  | { readonly kind: "refused" };

const UNINSTALL_TARGET_FIELDS = {
  targetSha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
  packageTargetSha256: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
} as const;

const CLI_UNINSTALL_STARTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "cli.uninstall.started",
  category: "diagnostic",
  owner: "keiko-cli",
  emitter: "uninstall.openUninstallActivity",
  fields: {
    removeState: { type: "boolean", dataClass: "closed-enum", required: true },
    removeLaunchers: { type: "boolean", dataClass: "closed-enum", required: true },
    removeScripts: { type: "boolean", dataClass: "closed-enum", required: true },
    dryRun: { type: "boolean", dataClass: "closed-enum", required: true },
    force: { type: "boolean", dataClass: "closed-enum", required: true },
    ...UNINSTALL_TARGET_FIELDS,
  },
  causal: "none",
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["cli-uninstall"],
  proofIds: ["cli.uninstall.started.persisted"],
  releaseImpact: "patch",
});

const CLI_UNINSTALL_FAILURE_REASONS = [
  "activity-log-unavailable",
  "activity-log-open-failed",
  "preflight-refused",
  "server-stop-refused",
  "launcher-removal-refused",
  "operation-error",
  "launcher-error",
  "package-read-failed",
  "package-parse-failed",
  "helper-refused",
  "removal-incomplete",
] as const;

type CliUninstallFailureReason = (typeof CLI_UNINSTALL_FAILURE_REASONS)[number];

const CLI_UNINSTALL_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "cli.uninstall.failed",
  category: "diagnostic",
  owner: "keiko-cli",
  emitter: "uninstall.emitUninstallFailure",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: CLI_UNINSTALL_FAILURE_REASONS,
    },
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
    ...UNINSTALL_TARGET_FIELDS,
  },
  causal: "none",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["cli-uninstall"],
  proofIds: ["cli.uninstall.failed.persisted"],
  releaseImpact: "patch",
});

const UNINSTALL_HANDOFF_OUTCOMES = [
  "resumed",
  "helper-ready",
  "helper-refused",
  "helper-lost",
  "residue-committed",
  "residue-reported",
] as const;

// What an interrupted earlier run left, as the journal and the registration tell it: the installation
// still had files, or only the registration remained. `none` for a first run. A journal that is
// still present when this run starts means the earlier helper did not finish; a removal that
// finished leaves neither journal nor registration.
const UNINSTALL_RESUME_STATES = ["none", "files-remaining", "installation-gone"] as const;

const UNINSTALL_HELPER_REFUSALS = [
  "none",
  "powershell-unavailable",
  "temp-inside-installation",
  "spawn-failed",
  "not-ready",
] as const;

type UninstallHandoffOutcome = (typeof UNINSTALL_HANDOFF_OUTCOMES)[number];

// How a removal that could not finish in one go was carried on (#4358): the helper that removes the
// running copy's own files after this command ends, the entries that stay and an interrupted
// earlier run that this one resumed. Closed outcomes and counts only, never a path.
const CLI_UNINSTALL_HANDOFF_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "cli.uninstall.handoff",
  category: "diagnostic",
  owner: "keiko-cli",
  emitter: "uninstall.emitUninstallHandoff",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: UNINSTALL_HANDOFF_OUTCOMES,
    },
    refusal: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: UNINSTALL_HELPER_REFUSALS,
    },
    resumeState: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: UNINSTALL_RESUME_STATES,
    },
    failureKind: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    removedCount: { type: "integer", dataClass: "count", required: true },
    residueFileCount: { type: "integer", dataClass: "count", required: true },
    residueDirectoryCount: { type: "integer", dataClass: "count", required: true },
    ...UNINSTALL_TARGET_FIELDS,
  },
  causal: "none",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["cli-uninstall"],
  proofIds: ["cli.uninstall.handoff.persisted"],
  releaseImpact: "patch",
});

const CLI_UNINSTALL_COMPLETED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "cli.uninstall.completed",
  category: "diagnostic",
  owner: "keiko-cli",
  emitter: "uninstall.emitUninstallCompleted",
  fields: {
    ...UNINSTALL_TARGET_FIELDS,
    stateDisposition: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "not-selected",
        "absent",
        "removed",
        "retained",
        "would-remove",
        "would-retain",
        "handed-off",
      ],
    },
    ownedFileCount: { type: "integer", dataClass: "count", required: true },
    retainedCount: { type: "integer", dataClass: "count", required: true },
    scriptCount: { type: "integer", dataClass: "count", required: true },
    gatewayServiceRetention: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["ownership-unverified", "managed-outside"],
    },
    dryRun: { type: "boolean", dataClass: "closed-enum", required: true },
  },
  causal: "none",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["cli-uninstall"],
  proofIds: ["cli.uninstall.completed.persisted"],
  releaseImpact: "patch",
});

interface UninstallActivityContext {
  readonly activityStateDir: string;
  readonly factory: CliSecurityLogSinkFactory | undefined;
  readonly correlationId: string | undefined;
  readonly targetSha256: string;
  readonly packageTargetSha256: string;
}

interface UninstallActivityComposition {
  readonly activityStateDir: string | undefined;
  readonly factory: CliSecurityLogSinkFactory | undefined;
}

function emitUninstallPreparationFailure(
  context: UninstallActivityContext,
  errorKind: string,
  reason: CliUninstallFailureReason,
): void {
  const sink = createCliSecurityLogSink(
    context.activityStateDir,
    context.factory,
    context.correlationId,
  );
  emitSecurityLogEvent(
    sink,
    activityLogEvent(
      CLI_UNINSTALL_FAILED_OPERATION,
      { level: "error", errorKind: activityLogErrorKindOr(errorKind, "internal") },
      {
        failureKind: errorKind,
        reason,
        targetSha256: context.targetSha256,
        packageTargetSha256: context.packageTargetSha256,
      },
    ),
  );
}

function resolveUninstallActivityContext(
  opts: UninstallOptions,
  stateDir: string,
  env: EnvSource,
  deps: ResolvedDeps,
  activityStateDirOverride: string | undefined,
  factory: CliSecurityLogSinkFactory | undefined,
): UninstallActivityContext {
  const layoutEvidence = installLayoutOverrideEvidence(env);
  return {
    activityStateDir:
      activityStateDirOverride ?? resolveCliControlStateDir(deps.platform, deps.homedir()),
    factory,
    correlationId: layoutEvidence?.correlationId,
    targetSha256: cliTargetIdentitySha256(stateDir),
    packageTargetSha256: cliTargetIdentitySha256(opts.packagePath),
  };
}

function emitUninstallStarted(
  sink: SecurityLogSink | undefined,
  opts: UninstallOptions,
  context: UninstallActivityContext,
): void {
  emitSecurityLogEvent(
    sink,
    activityLogEvent(
      CLI_UNINSTALL_STARTED_OPERATION,
      { level: "info" },
      {
        removeState: opts.scopes.state,
        removeLaunchers: opts.scopes.launchers,
        removeScripts: opts.scopes.scripts,
        dryRun: opts.dryRun,
        force: opts.force,
        targetSha256: context.targetSha256,
        packageTargetSha256: context.packageTargetSha256,
      },
    ),
  );
}

function openUninstallActivity(
  opts: UninstallOptions,
  env: EnvSource,
  io: CliIo,
  context: UninstallActivityContext,
): PreparedUninstallActivity {
  const layoutEvidencePending = installLayoutOverrideEvidence(env) !== undefined;
  const evidenceWritten = writeInstallLayoutOverrideEvidenceWithFactory(
    context.factory,
    context.activityStateDir,
    env,
  );
  if (layoutEvidencePending && !evidenceWritten) {
    emitUninstallPreparationFailure(
      context,
      "UninstallActivityLogUnavailableError",
      "activity-log-unavailable",
    );
    io.err(
      "keiko uninstall: refusing to consume a normalized install path because durable " +
        "activity logging is unavailable.\n",
    );
    return { kind: "refused" };
  }
  const sink = createCliSecurityLogSink(
    context.activityStateDir,
    context.factory,
    context.correlationId,
  );
  emitUninstallStarted(sink, opts, context);
  return {
    kind: "ready",
    correlationId: context.correlationId,
    sink,
    activityStateDir: context.activityStateDir,
    targetSha256: context.targetSha256,
    packageTargetSha256: context.packageTargetSha256,
  };
}

function prepareUninstallActivity(
  opts: UninstallOptions,
  stateDir: string,
  env: EnvSource,
  io: CliIo,
  deps: ResolvedDeps,
  composition: UninstallActivityComposition,
): PreparedUninstallActivity {
  const context = resolveUninstallActivityContext(
    opts,
    stateDir,
    env,
    deps,
    composition.activityStateDir,
    composition.factory,
  );
  let controlStateValidated = false;
  try {
    if (
      (opts.scopes.state || opts.scopes.launchers) &&
      cliControlStateConflictsWithTarget(context.activityStateDir, stateDir, deps.platform)
    ) {
      io.err(
        "keiko uninstall: refusing to run because the reserved CLI control state overlaps the " +
          "selected state tree. Select a different --state-dir.\n",
      );
      return { kind: "refused" };
    }
    controlStateValidated = true;
    return openUninstallActivity(opts, env, io, context);
  } catch (error) {
    if (controlStateValidated) {
      emitUninstallPreparationFailure(
        context,
        securityErrorKind(error),
        "activity-log-open-failed",
      );
    }
    io.err("keiko uninstall: the reserved CLI control state could not be validated or opened.\n");
    return { kind: "refused" };
  }
}

function emitUninstallFailure(
  activity: Extract<PreparedUninstallActivity, { readonly kind: "ready" }>,
  errorKind: string,
  reason: CliUninstallFailureReason,
): void {
  emitSecurityLogEvent(
    activity.sink,
    activityLogEvent(
      CLI_UNINSTALL_FAILED_OPERATION,
      { level: "error", errorKind: activityLogErrorKindOr(errorKind, "internal") },
      {
        failureKind: errorKind,
        reason,
        targetSha256: activity.targetSha256,
        packageTargetSha256: activity.packageTargetSha256,
      },
    ),
  );
}

const HELPER_REFUSED_MESSAGE =
  "keiko uninstall: nothing was removed. This command runs from inside the installation it is asked to remove, " +
  "and the helper that finishes the removal after the command ends could not be started here " +
  "(PowerShell may be blocked by policy). Run the uninstall from the downloaded Keiko release package " +
  "instead: its own runtime lies outside the installation.\n";

function managedRemovalContext(
  opts: UninstallOptions,
  io: CliIo,
  env: EnvSource,
  deps: ResolvedDeps,
  stateDir: string,
  securityLogSink: SecurityLogSink | undefined,
): ManagedRemovalContext {
  return {
    dryRun: opts.dryRun,
    io,
    env,
    stateDir,
    homedir: deps.homedir(),
    securityLogSink,
    deps: deps.managedRemoval,
  };
}

interface UninstallHandoffFields {
  readonly refusal?: (typeof UNINSTALL_HELPER_REFUSALS)[number];
  readonly failureKind?: string | undefined;
  readonly resumeState?: (typeof UNINSTALL_RESUME_STATES)[number];
  readonly removedCount?: number;
  readonly residueFileCount?: number;
  readonly residueDirectoryCount?: number;
}

const WARNING_HANDOFF_OUTCOMES: ReadonlySet<UninstallHandoffOutcome> = new Set([
  "helper-refused",
  "helper-lost",
  "residue-reported",
]);

function handoffCounts(fields: UninstallHandoffFields): {
  readonly removedCount: number;
  readonly residueFileCount: number;
  readonly residueDirectoryCount: number;
} {
  return {
    removedCount: fields.removedCount ?? 0,
    residueFileCount: fields.residueFileCount ?? 0,
    residueDirectoryCount: fields.residueDirectoryCount ?? 0,
  };
}

function emitUninstallHandoff(
  activity: Extract<PreparedUninstallActivity, { readonly kind: "ready" }>,
  outcome: UninstallHandoffOutcome,
  fields: UninstallHandoffFields = {},
): void {
  emitSecurityLogEvent(
    activity.sink,
    activityLogEvent(
      CLI_UNINSTALL_HANDOFF_OPERATION,
      { level: WARNING_HANDOFF_OUTCOMES.has(outcome) ? "warn" : "info" },
      {
        outcome,
        refusal: fields.refusal ?? "none",
        resumeState: fields.resumeState ?? "none",
        ...(fields.failureKind === undefined ? {} : { failureKind: fields.failureKind }),
        ...handoffCounts(fields),
        targetSha256: activity.targetSha256,
        packageTargetSha256: activity.packageTargetSha256,
      },
    ),
  );
}

function refuseHelperStart(
  refused: Extract<ManagedRemovalPlanResult, { readonly kind: "refused" }>,
  io: CliIo,
  activity: Extract<PreparedUninstallActivity, { readonly kind: "ready" }>,
): number {
  io.err(HELPER_REFUSED_MESSAGE);
  emitUninstallHandoff(activity, "helper-refused", {
    refusal: refused.reason,
    failureKind: refused.failureKind,
  });
  emitUninstallFailure(activity, refused.failureKind ?? "UninstallHelperRefused", "helper-refused");
  return 1;
}

interface ManagedStepOutcome {
  /** State files that stay until a helper removes them last. */
  readonly held: ReadonlySet<string>;
  /** Entries of the installation remain and no helper takes them: the run did not finish. */
  readonly incomplete: boolean;
}

function reportManagedResult(
  result: ManagedRemovalResult,
  io: CliIo,
  activity: Extract<PreparedUninstallActivity, { readonly kind: "ready" }>,
  resumeState: (typeof UNINSTALL_RESUME_STATES)[number],
): ManagedStepOutcome {
  if (result.kind === "handed-off") {
    emitUninstallHandoff(activity, "residue-committed", { ...result, resumeState });
    io.out(
      `keiko uninstall: removed ${String(result.removedCount)} files. The last ${String(result.residueFileCount + result.residueDirectoryCount)} ` +
        "entries of this copy are removed when this command ends. If the helper cannot remove them all, " +
        "the installation stays registered: run keiko uninstall again from the downloaded Keiko release package, " +
        "and it names what is left.\n",
    );
    return { held: new Set(result.deferredStatePaths), incomplete: false };
  }
  if (result.kind === "incomplete") {
    emitUninstallHandoff(activity, result.helperLost ? "helper-lost" : "residue-reported", {
      ...result,
      resumeState,
    });
    const count = String(result.residueFileCount + result.residueDirectoryCount);
    io.err(
      result.helperLost
        ? `keiko uninstall: ${count} entries of the installation remain and the helper that was to remove them has stopped. ` +
            "Nothing else was changed, and the installation is still registered. Run keiko uninstall again, from the downloaded Keiko release package, to finish it.\n"
        : `keiko uninstall: ${count} entries of the installation could not be removed ` +
            "(another program holds them). Nothing else was changed. Close that program and run keiko uninstall again; it continues where this run stopped.\n",
    );
    return { held: new Set(), incomplete: true };
  }
  return { held: new Set(), incomplete: false };
}

function applyManagedStep(
  planned: ManagedRemovalPlanResult,
  context: ManagedRemovalContext,
  activity: Extract<PreparedUninstallActivity, { readonly kind: "ready" }>,
): ManagedStepOutcome {
  if (planned.kind !== "ready") return { held: new Set(), incomplete: false };
  if (planned.plan.resume !== "none") {
    emitUninstallHandoff(activity, "resumed", { resumeState: planned.plan.resume });
  }
  const resumeState = planned.plan.resume;
  if (planned.plan.helper !== undefined) {
    emitUninstallHandoff(activity, "helper-ready", { resumeState });
  }
  return reportManagedResult(
    applyManagedRemoval(planned.plan, context),
    context.io,
    activity,
    resumeState,
  );
}

function emitUninstallCompleted(
  activity: Extract<PreparedUninstallActivity, { readonly kind: "ready" }>,
  opts: UninstallOptions,
  stateOutcome: StateRemovalOutcome,
  scriptCount: number,
  gatewayServiceRetention: GatewayServiceRetention | undefined,
): void {
  emitSecurityLogEvent(
    activity.sink,
    activityLogEvent(
      CLI_UNINSTALL_COMPLETED_OPERATION,
      { level: "info" },
      {
        targetSha256: activity.targetSha256,
        packageTargetSha256: activity.packageTargetSha256,
        stateDisposition: stateOutcome.disposition,
        ownedFileCount: stateOutcome.ownedFileCount,
        retainedCount: stateOutcome.retainedCount,
        scriptCount,
        dryRun: opts.dryRun,
        ...(gatewayServiceRetention === undefined ? {} : { gatewayServiceRetention }),
      },
    ),
  );
}

const MAX_KEPT_NAMES = 5;

// The last line of a real run says plainly what stays and where, so "uninstalled completely" can be
// read off the command: entries that are not Keiko's artifacts are never removed, and the activity
// log of this command lives outside the state it removes, as the evidence of what it did.
function printKeptSummary(
  io: CliIo,
  opts: UninstallOptions,
  state: StateRemovalOutcome & UndoStepOutcome,
  stateDir: string,
  activity: Extract<PreparedUninstallActivity, { readonly kind: "ready" }>,
): void {
  if (opts.dryRun || !opts.scopes.state) return;
  const kept: string[] = [];
  if (state.retainedNames.length > 0) {
    const shown = safeForTerminal(state.retainedNames.slice(0, MAX_KEPT_NAMES).join(", "));
    const more = state.retainedNames.length - MAX_KEPT_NAMES;
    const moreText = more > 0 ? `, and ${String(more)} more` : "";
    kept.push(
      `${String(state.retainedNames.length)} entries in ${stateDir} that Keiko left in place (${shown}${moreText})`,
    );
  }
  if (state.undo === "left")
    kept.push(
      `Workbench Undo data in ${WINDOWS_UNDO_FOLDER} that could not be removed (other Keiko installations keep data there too)`,
    );
  if (state.ownFolder)
    kept.push(
      `Workbench Undo data in ${WINDOWS_UNDO_FOLDER} for the data folder you set with KEIKO_UI_DATA_DIR`,
    );
  if (activity.sink !== undefined) {
    kept.push(`the activity log of this command in ${activity.activityStateDir}`);
  }
  io.out(
    kept.length === 0
      ? "keiko uninstall: nothing of Keiko's was kept.\n"
      : `keiko uninstall: kept ${kept.join("; and ")}.\n`,
  );
}

interface UndoStepOutcome {
  readonly undo: WindowsUndoMaintenance;
  /** Undo data that belongs to a data folder the person chose, which this command leaves alone. */
  readonly ownFolder: boolean;
}

// It never stops the uninstall: what stays is named with its folder in the last line.
async function removeUndoStep(
  opts: UninstallOptions,
  stateDir: string,
  io: CliIo,
  env: EnvSource,
  correlationId: string | undefined,
): Promise<UndoStepOutcome> {
  if (!opts.scopes.state) return { undo: "none", ownFolder: false };
  const undo = await maintainWindowsUndo(stateDir, opts.dryRun, correlationId);
  if (undo === "cleaned")
    io.out(
      opts.dryRun
        ? "Would remove private Windows Undo data.\n"
        : "Removed private Windows Undo data.\n",
    );
  const own = env.KEIKO_UI_DATA_DIR;
  return { undo, ownFolder: await windowsUndoOfOwnFolder(stateDir, own, correlationId) };
}

async function executeUninstall(
  opts: UninstallOptions,
  io: CliIo,
  env: EnvSource,
  deps: ResolvedDeps,
  stateDir: string,
  activity: Extract<PreparedUninstallActivity, { readonly kind: "ready" }>,
): Promise<number> {
  const preflight = uninstallPreflight(opts, io, stateDir, activity.sink);
  if (preflight.refused) {
    emitUninstallFailure(activity, "UninstallPreflightError", "preflight-refused");
    return 1;
  }
  const scripts = prepareScriptsStep(opts);
  const context = managedRemovalContext(opts, io, env, deps, stateDir, activity.sink);
  const removeLaunchers = prepareLaunchersStep(opts, io, deps, stateDir, context.securityLogSink);
  const planned: ManagedRemovalPlanResult = opts.scopes.state
    ? await planManagedRemoval(context)
    : { kind: "none" };
  if (planned.kind === "refused") {
    return refuseHelperStart(planned, io, activity);
  }
  if ((await ensureServerStoppable(opts, io, deps, stateDir, activity.sink)) === "refused") {
    emitUninstallFailure(activity, "UninstallStateInUseError", "server-stop-refused");
    return 1;
  }
  const undo = await removeUndoStep(opts, stateDir, io, env, activity.correlationId);
  const gatewayServiceRetention = opts.scopes.state
    ? reportWindowsGatewayServiceRetention({ platform: deps.platform, env, io })
    : undefined;
  const launcherRefused = removeLaunchers();
  const scriptCount = applyScriptsStep(scripts, io, opts.dryRun);
  const managed = applyManagedStep(planned, context, activity);
  if (managed.incomplete) {
    emitUninstallFailure(activity, "UninstallRemovalIncomplete", "removal-incomplete");
    return 1;
  }
  const stateOutcome = removeStateStep(opts, io, stateDir, managed.held);
  printPackageGuidance(io, deps, planned.kind === "ready");
  printKeptSummary(io, opts, { ...stateOutcome, ...undo }, stateDir, activity);
  if (launcherRefused > 0) {
    emitUninstallFailure(activity, "LauncherRemovalRefused", "launcher-removal-refused");
    return 1;
  }
  emitUninstallCompleted(activity, opts, stateOutcome, scriptCount, gatewayServiceRetention);
  return 0;
}

function reportUninstallException(
  error: unknown,
  io: CliIo,
  activity: Extract<PreparedUninstallActivity, { readonly kind: "ready" }>,
): number {
  let reason: CliUninstallFailureReason = "operation-error";
  if (error instanceof LauncherError) reason = "launcher-error";
  if (error instanceof UninstallPackageReadError) reason = "package-read-failed";
  if (error instanceof UninstallPackageParseError) reason = "package-parse-failed";
  emitUninstallFailure(activity, securityErrorKind(error), reason);
  if (error instanceof LauncherError) {
    io.err(`${error.message}\n`);
    return 1;
  }
  const text = error instanceof Error ? error.message : String(error);
  io.err(`keiko uninstall: ${safeForTerminal(text)}\n`);
  return 1;
}

function uninstallNeedsLifecycleGuard(options: UninstallOptions): boolean {
  return !options.dryRun && (options.scopes.state || options.scopes.launchers);
}

export async function runUninstallCli(
  args: readonly string[],
  io: CliIo,
  env: EnvSource,
  deps: UninstallCliDeps = {},
): Promise<number> {
  const resolved = resolveDeps(deps);
  const opts = parseUninstallArgs(args, resolved.cwd);
  if (opts === "help") {
    io.out(USAGE);
    return 0;
  }
  if (opts === null) {
    io.err(USAGE);
    return 2;
  }
  const stateDir = resolveStateDir(resolved.cwd, env, opts.stateDirArg);
  const activity = prepareUninstallActivity(opts, stateDir, env, io, resolved, {
    activityStateDir: deps.activityStateDir,
    factory: deps.securityLogSinkFactory,
  });
  if (activity.kind === "refused") return 1;
  try {
    // Preflight stays inside this catch: EACCES/EIO is a scoped command failure, not a fatal crash.
    const operation = (): Promise<number> =>
      executeUninstall(opts, io, env, resolved, stateDir, activity);
    if (!uninstallNeedsLifecycleGuard(opts)) return await operation();
    const guarded = await withUiLifecycleGuard(stateDir, true, operation, resolved.homedir(), {
      launcherProjectDir: opts.scopes.launchers ? resolved.cwd : undefined,
    });
    if (guarded.kind === "complete") return guarded.value;
    emitUninstallFailure(activity, "UninstallStateInUseError", "server-stop-refused");
    io.err("keiko uninstall: another UI lifecycle operation is in progress; state retained.\n");
    return 1;
  } catch (error) {
    return reportUninstallException(error, io, activity);
  }
}
