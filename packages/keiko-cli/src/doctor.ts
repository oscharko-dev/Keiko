import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { parsePackageManifestJson } from "./package-manifest-json.js";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
// From the contracts leaf, not the keiko-sdk fat barrel (GEN-PERF-CLI-001).
import { KEIKO_PRODUCT_VERSION as SDK_VERSION } from "@oscharko-dev/keiko-contracts/runtime/version";
import { KEIKO_START_SCRIPT } from "./init.js";
import type { CliIo } from "./runner.js";
import {
  collectInstallInventory,
  defaultInstallInventoryContext,
  type InstallInventoryContext,
} from "./install-inventory.js";
import {
  writeDoctorInventoryActivityLog,
  type DoctorInventoryLogDeps,
} from "./install-inventory-activity-log.js";
import { renderInstallInventory } from "./install-inventory-render.js";
import { printableText } from "./install-inventory-text.js";
import { cliActivityLogSink } from "./cli-activity-log.js";
import {
  hasBuiltKeikoLayout,
  localPackageRoot,
  resolvePreferredInstallLayout,
} from "./install-layout.js";

const USAGE = `Usage:
  keiko doctor

Shows which Keiko runs and which other installs on this computer are stale.
`;

interface PackageJsonLike {
  readonly version?: unknown;
}

interface LocalInstall {
  readonly packageRoot: string;
  readonly cliEntry: string;
  readonly version: string;
}

interface DoctorReport {
  readonly cwd: string;
  readonly runningEntry: string | undefined;
  readonly runningVersion: string;
  readonly localBuildBin: string | undefined;
  readonly localPackageInstall: LocalInstall | undefined;
  readonly warning: string | undefined;
}

export interface DoctorCliDeps {
  readonly cwd?: string | undefined;
  readonly argv?: readonly string[] | undefined;
  // Test seam for the install inventory (home folder, platform, versions); defaults to this process.
  readonly inventory?: Partial<InstallInventoryContext> | undefined;
  // Test seam for the Activity Log line; defaults to the CLI's log helper and this process.
  readonly activityLog?: Partial<DoctorInventoryLogDeps> | undefined;
}

function readVersion(packageJsonPath: string): string | undefined {
  if (!existsSync(packageJsonPath)) return undefined;
  try {
    const parsed = parsePackageManifestJson(
      readFileSync(packageJsonPath, "utf8"),
    ) as PackageJsonLike;
    // The manifest is workspace input and its version is printed: no character may steer the terminal.
    return typeof parsed.version === "string" ? printableText(parsed.version) : undefined;
  } catch {
    return undefined;
  }
}

function projectCliEntry(cwd: string): string {
  return resolve(localPackageRoot(cwd), "dist", "cli", "index.js");
}

function resolveLocalPackageInstall(cwd: string): LocalInstall | undefined {
  const packageRoot = localPackageRoot(cwd);
  const cliEntry = projectCliEntry(cwd);
  const version = readVersion(join(packageRoot, "package.json"));
  if (!hasBuiltKeikoLayout(packageRoot) || version === undefined) return undefined;
  return { packageRoot, cliEntry, version };
}

function resolveRunningEntry(argv: readonly string[] | undefined): string | undefined {
  const entry = argv?.[1];
  if (typeof entry !== "string") return undefined;
  const windowsAbsolute = /^[A-Za-z]:[\\/]/.test(entry);
  if (!isAbsolute(entry) && !windowsAbsolute) return undefined;
  return entry;
}

// npm links `node_modules/.bin/keiko` to the installed package's own `dist/cli/index.js`, so a
// project install runs the very file it reports, under another name. Compare which file both
// entries are, not how they are spelled: the file identity also holds on a case-insensitive
// filesystem, where realpath keeps the casing it was given. Without an identity (an entry that
// does not exist or cannot be looked up, or a filesystem without inode numbers) compare where
// the entries lead. `existsSync` reports a lookup the user may not make (EACCES) as absent.
function entryIdentity(entry: string): string | undefined {
  if (!existsSync(entry)) return undefined;
  const stat = statSync(entry, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined || stat.ino === 0n) return undefined;
  return `${String(stat.dev)}:${String(stat.ino)}`;
}

function canonicalEntry(entry: string): string {
  return existsSync(entry) ? realpathSync(entry) : entry;
}

function isOtherEntry(runningEntry: string, expectedEntry: string): boolean {
  const runningIdentity = entryIdentity(runningEntry);
  const expectedIdentity = entryIdentity(expectedEntry);
  if (runningIdentity !== undefined && expectedIdentity !== undefined) {
    return runningIdentity !== expectedIdentity;
  }
  return canonicalEntry(runningEntry) !== canonicalEntry(expectedEntry);
}

function staleBinaryWarning(report: DoctorReport): string | undefined {
  const runningEntry = report.runningEntry;
  if (runningEntry === undefined) return undefined;
  if (report.localBuildBin !== undefined && isOtherEntry(runningEntry, report.localBuildBin)) {
    return (
      "You are running Keiko from a different binary than this checkout's built CLI entry.\n" +
      `  running: ${printableText(runningEntry)}\n` +
      `  local build: ${printableText(report.localBuildBin)}\n` +
      (report.localBuildBin === projectCliEntry(report.cwd)
        ? `Run \`${KEIKO_START_SCRIPT}\` from the project folder.`
        : "Run `node ./dist/cli/index.js start` from this checkout.")
    );
  }
  const localInstall = report.localPackageInstall;
  if (localInstall !== undefined && isOtherEntry(runningEntry, localInstall.cliEntry)) {
    return (
      "You are running a different Keiko binary than the package installed in this workspace.\n" +
      `  running: ${report.runningVersion} (${printableText(runningEntry)})\n` +
      `  local install: ${localInstall.version} (${printableText(localInstall.cliEntry)})\n` +
      `Run \`${KEIKO_START_SCRIPT}\` from the project folder.`
    );
  }
  return undefined;
}

export function collectDoctorReport(deps: DoctorCliDeps = {}): DoctorReport {
  const cwd = deps.cwd ?? process.cwd();
  const runningEntry = resolveRunningEntry(deps.argv ?? process.argv);
  const localBuildBin = resolvePreferredInstallLayout(cwd)?.binPath;
  const localPackageInstall = resolveLocalPackageInstall(cwd);
  const report: DoctorReport = {
    cwd,
    runningEntry,
    runningVersion: SDK_VERSION,
    localBuildBin,
    localPackageInstall,
    warning: undefined,
  };
  return { ...report, warning: staleBinaryWarning(report) };
}

function windowsRemediation(): string {
  return [
    "Windows remediation:",
    "  1. Run `where.exe keiko` to see which global shim wins on PATH.",
    `  2. For a project install, run \`${KEIKO_START_SCRIPT}\` from the project folder.`,
    "  3. If a stale install is listed above, follow its next step: a global one is removed with its own",
    "     npm folder as `--prefix`, since a plain `npm uninstall -g` acts on the active npm folder.",
    "  4. From a built source checkout, run `node .\\dist\\cli\\index.js start`.",
  ].join("\n");
}

function posixRemediation(): string {
  return [
    "macOS/Linux remediation:",
    "  1. Run `which keiko` to see which global binary wins on PATH.",
    `  2. For a project install, run \`${KEIKO_START_SCRIPT}\` from the project folder.`,
    "  3. If a stale install is listed above, follow its next step: a global one is removed with its own",
    "     npm folder as `--prefix`, since a plain `npm uninstall -g` acts on the active npm folder.",
    "  4. From a built source checkout, run `node ./dist/cli/index.js start`.",
  ].join("\n");
}

export function emitDoctorWarning(io: CliIo, deps: DoctorCliDeps = {}): void {
  const report = collectDoctorReport(deps);
  if (report.warning === undefined) return;
  io.err(`keiko warning: stale launch path detected.\n${report.warning}\n`);
}

function inventoryContext(env: EnvSource, deps: DoctorCliDeps): InstallInventoryContext {
  return defaultInstallInventoryContext({
    env,
    ...(deps.cwd === undefined ? {} : { cwd: deps.cwd }),
    ...(deps.argv === undefined ? {} : { argv: deps.argv }),
    ...deps.inventory,
  });
}

// A location comes from the computer: like every other value doctor prints from it, it passes
// `printableText`, so a folder name cannot steer the terminal or fake a line of the report.
function shownLocation(location: string | undefined, absent: string): string {
  return location === undefined ? absent : printableText(location);
}

function printLaunchReport(io: CliIo, report: DoctorReport): void {
  io.out(`Keiko doctor\n`);
  io.out(`  cwd: ${printableText(report.cwd)}\n`);
  io.out(`  running version: ${report.runningVersion}\n`);
  io.out(`  running entry: ${shownLocation(report.runningEntry, "(unavailable)")}\n`);
  io.out(`  local built CLI: ${shownLocation(report.localBuildBin, "(not found)")}\n`);
  io.out(
    `  local installed package: ${shownLocation(report.localPackageInstall?.cliEntry, "(not found)")}\n`,
  );
  io.out(`  local installed version: ${report.localPackageInstall?.version ?? "(not found)"}\n`);
  if (report.warning !== undefined) {
    io.out(`\nDiagnosis:\n${report.warning}\n\n`);
  } else {
    io.out("\nDiagnosis:\nNo stale-launch mismatch detected.\n\n");
  }
}

// Doctor has to work on a damaged install, and the log helper loads the server module, which may be
// exactly what is broken. So the whole report is printed and the exit code fixed first; the log
// line comes last, and a log that cannot be written changes neither.
export async function runDoctorCli(
  args: readonly string[],
  io: CliIo,
  env: EnvSource,
  deps: DoctorCliDeps = {},
): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.out(USAGE);
    return 0;
  }
  printLaunchReport(io, collectDoctorReport(deps));
  const context = inventoryContext(env, deps);
  const inventory = collectInstallInventory(context);
  io.out(`${renderInstallInventory(inventory, context)}\n`);
  io.out(`${process.platform === "win32" ? windowsRemediation() : posixRemediation()}\n`);
  const exitCode = 0;
  await writeDoctorInventoryActivityLog(inventory, {
    loadSink: cliActivityLogSink,
    env,
    cwd: context.cwd,
    notice: (text): void => {
      io.err(text);
    },
    ...deps.activityLog,
  });
  return exitCode;
}
