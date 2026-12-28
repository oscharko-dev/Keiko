import { currentProcessId, isProcessAlive } from "@oscharko-dev/keiko-security/process-scope";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  opendirSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  fstatSync,
  writeFileSync,
  statSync,
  type Stats,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import {
  type FailedSetupRegistration,
  type ManagedRootLocator,
  type ManagedSetupRegistration,
  readManagedRegistration,
  registrationMatches,
  portableInstallRootFoldedSha256,
  portableInstallRootIdentityForRemoval,
  registrationResumeMatches,
  writeFailedRegistration,
  writeManagedRegistration,
  hasPortableInstallRegistration,
  isPortableInstallRegistrationCorrupt,
  readPortableInstallRegistration,
  type PortableInstallRegistration,
} from "./portable-registration.js";
import {
  inspectPortableManagedInstall,
  inspectPortableManagedInstallWithAllowedWindowsGenerationRoots,
  installNativeRegistration,
  parseWindowsStartMenuRegistration,
  removePortableManagedInstall,
  type PortableRegistrationOptions,
  type ManagedInstallScan,
  windowsLegacyStartMenuRegistrationPath,
  windowsStartMenuRegistrationPath,
} from "./portable-maintenance.js";
import { assertManagedRootAllowed } from "./portable-root-policy.js";
import { readExactFileBytes } from "./small-state-file.js";
import type { CliIo } from "./runner.js";
import type { UninstallJournal } from "./uninstall-journal.js";
import {
  defaultManagedRoot,
  isPortableTarget,
  layoutFor,
  layoutForSetupManifest,
  portableLaunchFiles,
  PACKAGE_NAME,
  parseWindowsGenerationBinding,
  primaryLauncherName,
  targetRuntime,
  type PortableLayout,
  type PortableTarget,
  type SetupManifest,
  type SetupRuntimeManifest,
  type SetupStatus,
} from "./portable-shared.js";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import type { SecurityLogSink } from "@oscharko-dev/keiko-security";
import {
  atomicPublishRename,
  atomicPublishTreeSwap,
  withCwdOutsideTree,
} from "@oscharko-dev/keiko-security/fs-atomic-rename";
import { WindowsLocalVolumeError } from "@oscharko-dev/keiko-security/windows-local-volume";
import {
  attestPortableTreeKht1Sync,
  PortableTreeAttestationError,
} from "@oscharko-dev/keiko-security/portable-tree-attestation";

export interface ValidatedPortableRoot {
  readonly layout: PortableLayout;
  readonly manifest: SetupManifest;
}

export interface PortableManagedUpgradeInput {
  readonly target: PortableTarget;
  readonly source: ValidatedPortableRoot;
  readonly current: ValidatedPortableRoot;
  readonly managedRoot: string;
  readonly stateDir: string;
  readonly env: EnvSource;
  readonly home: string;
  readonly now: Date;
  readonly io: CliIo;
  readonly securityLogSink?: SecurityLogSink | undefined;
}

type PortableManagedReplacementInput = Omit<PortableManagedUpgradeInput, "current">;

interface StableVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

interface PortableUpgradePaths {
  readonly managedRoot: string;
  readonly stagingRoot: string;
  readonly stagedTarget: string;
  readonly backupRoot: string;
  readonly backupTarget: string;
}

class PortableUpgradeRollbackError extends Error {
  readonly rollbackCause: unknown;

  constructor(backupRoot: string, promotionCause: unknown, rollbackCause: unknown) {
    super(
      `portable upgrade failed and automatic rollback also failed; the previous install was preserved at ${backupRoot} — restore it manually`,
      { cause: promotionCause },
    );
    this.name = "PortableUpgradeRollbackError";
    this.rollbackCause = rollbackCause;
  }
}

export class PortableSetupBusyError extends Error {
  constructor() {
    super("portable setup or upgrade is already in progress");
    this.name = "PortableSetupBusyError";
  }
}

class PortableSetupFailureRecordedError extends Error {
  public constructor(public readonly original: unknown) {
    super(original instanceof Error ? original.message : "portable setup failed");
  }
}

class PortableManagedRegistrationRepairError extends Error {
  public constructor(public readonly original: unknown) {
    super(original instanceof Error ? original.message : "portable registration repair failed");
  }
}

const STABLE_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const PORTABLE_TARGETS = ["linux-x64", "windows-x64", "macos-arm64", "macos-x64"] as const;
const PORTABLE_SETUP_LOCK = "portable-setup.lock";
const MAX_PORTABLE_JSON_BYTES = 1 << 20;
const PORTABLE_READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
// Match the bounded portable staging and handoff operation budget for validation of the same payload.
const PORTABLE_OPERATION_TIMEOUT_MS = 15 * 60_000;
const MAX_ROOT_LAUNCHER_BYTES = 64 * 1024 * 1024;
const PORTABLE_FILE_READ_BYTES = 64 * 1024;
const WINDOWS_SUPPORT_LAUNCHER =
  '@echo off\r\nset "SCRIPT_DIR=%~dp0"\r\n"%SCRIPT_DIR%..\\Keiko.exe" %*\r\n';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSetupRuntime(value: unknown): SetupRuntimeManifest {
  if (!isRecord(value)) throw new Error("portable setup manifest runtime is malformed");
  const nodePlatform = value.nodePlatform;
  const nodeArchitecture = value.nodeArchitecture;
  if (nodePlatform !== "linux" && nodePlatform !== "win32" && nodePlatform !== "darwin") {
    throw new Error("portable setup manifest runtime platform is unsupported");
  }
  if (nodeArchitecture !== "x64" && nodeArchitecture !== "arm64") {
    throw new Error("portable setup manifest runtime architecture is unsupported");
  }
  return { nodePlatform, nodeArchitecture };
}

function parseSetupManifest(path: string): SetupManifest {
  const raw = JSON.parse(
    readPortableFile(path, "portable setup manifest is unsafe").toString("utf8"),
  ) as unknown;
  if (!isRecord(raw) || (raw.schemaVersion !== 1 && raw.schemaVersion !== 2)) {
    throw new Error("portable setup manifest is malformed");
  }
  if (raw.schemaVersion === 2 && raw.windowsGeneration === undefined) {
    throw new Error("portable setup manifest is malformed");
  }
  const targetName = typeof raw.platformTarget === "string" ? raw.platformTarget : undefined;
  if (!isPortableTarget(targetName)) {
    throw new Error("portable setup manifest target is unsupported");
  }
  return parseSetupManifestRecord(raw, targetName);
}

function parseSetupManifestRecord(
  raw: Record<string, unknown>,
  targetName: PortableTarget,
): SetupManifest {
  const packageName = raw.packageName;
  const packageVersion = raw.packageVersion;
  const stable = raw.stable;
  const primaryLauncher = raw.primaryLauncher;
  const bootstrapUpdateEligible = raw.bootstrapUpdateEligible;
  if (typeof packageName !== "string" || typeof packageVersion !== "string") {
    throw new TypeError("portable setup manifest package fields are malformed");
  }
  if (typeof stable !== "boolean" || typeof bootstrapUpdateEligible !== "boolean") {
    throw new TypeError("portable setup manifest state flags are malformed");
  }
  if (typeof primaryLauncher !== "string") {
    throw new TypeError("portable setup manifest launcher field is malformed");
  }
  const fields = {
    platformTarget: targetName,
    packageName,
    packageVersion,
    stable,
    primaryLauncher,
    bootstrapUpdateEligible,
    runtime: parseSetupRuntime(raw.runtime),
  };
  if (raw.schemaVersion === 1) return { schemaVersion: 1, ...fields };
  if (targetName !== "windows-x64" || primaryLauncher !== "Keiko.exe") {
    throw new Error("portable setup manifest schema is unsupported for target");
  }
  return {
    schemaVersion: 2,
    ...fields,
    platformTarget: "windows-x64",
    primaryLauncher: "Keiko.exe",
    windowsGeneration: parseWindowsGenerationBinding(raw.windowsGeneration),
  };
}

function validateSetupManifest(manifest: SetupManifest, target: PortableTarget): void {
  const runtime = targetRuntime(target);
  if (manifest.platformTarget !== target)
    throw new Error("portable setup manifest target mismatch");
  if (manifest.packageName !== PACKAGE_NAME)
    throw new Error("portable setup manifest package mismatch");
  if (!manifest.stable) throw new Error("portable setup manifest must describe a stable release");
  if (manifest.bootstrapUpdateEligible) throw new Error("bootstrap roots are not update eligible");
  if (manifest.primaryLauncher !== primaryLauncherName(target)) {
    throw new Error("portable setup manifest launcher target mismatch");
  }
  if (
    manifest.runtime.nodePlatform !== runtime.nodePlatform ||
    manifest.runtime.nodeArchitecture !== runtime.nodeArchitecture
  ) {
    throw new Error("portable setup manifest runtime target mismatch");
  }
}

function validateLayout(
  layout: PortableLayout,
  manifest: SetupManifest,
  deadline: number,
  securityLogSink?: SecurityLogSink,
): void {
  for (const file of portableLaunchFiles(layout)) {
    assertPortableFilePresent(file.path, `missing portable ${file.label}`);
  }
  if (manifest.schemaVersion === 2) {
    validateWindowsGenerationLayout(layout, manifest, deadline, securityLogSink);
  }
  validateAppPackage(layout.packageJsonPath, manifest.packageVersion);
}

function assertPortableFilePresent(path: string, message: string): void {
  let descriptor: number;
  try {
    descriptor = openSync(path, PORTABLE_READ_FLAGS);
  } catch (error) {
    throw new Error(message, { cause: error });
  }
  try {
    const before = lstatSync(path);
    const opened = fstatSync(descriptor);
    assertPortableFileOpened(before, opened, message);
    const after = fstatSync(descriptor);
    const current = lstatSync(path);
    const stable = [
      after.dev === opened.dev,
      after.ino === opened.ino,
      after.size === opened.size,
      after.mtimeMs === opened.mtimeMs,
      current.dev === opened.dev,
      current.ino === opened.ino,
      current.size === opened.size,
      current.mtimeMs === opened.mtimeMs,
    ].every(Boolean);
    if (!stable) throw new Error(message);
  } finally {
    closeSync(descriptor);
  }
}

function readPortableFile(path: string, message: string): Buffer {
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch (error) {
    throw new Error(message, { cause: error });
  }
  if (!stat.isFile() || stat.size > MAX_PORTABLE_JSON_BYTES) throw new Error(message);
  return readPortableFileExact(
    path,
    message,
    stat.size,
    Date.now() + PORTABLE_OPERATION_TIMEOUT_MS,
  );
}

function readPortableFileExact(
  path: string,
  message: string,
  expectedSize: number,
  deadline: number,
): Buffer {
  let descriptor: number;
  try {
    descriptor = openSync(path, PORTABLE_READ_FLAGS);
  } catch (error) {
    throw new Error(message, { cause: error });
  }
  try {
    const before = lstatSync(path);
    const opened = fstatSync(descriptor);
    assertPortableFileOpened(before, opened, message);
    if (opened.size !== expectedSize) throw new Error(message);
    const bytes = readExactFileBytes(descriptor, expectedSize, message, () => {
      assertPortableValidationDeadline(deadline);
    });
    const after = fstatSync(descriptor);
    const current = lstatSync(path);
    assertPortableFileStable(bytes.byteLength, opened, after, current, message);
    assertPortableValidationDeadline(deadline);
    return bytes;
  } finally {
    closeSync(descriptor);
  }
}

function assertPortableFileOpened(before: Stats, opened: Stats, message: string): void {
  const valid = [
    before.isFile(),
    !before.isSymbolicLink(),
    before.nlink === 1,
    opened.isFile(),
    opened.nlink === 1,
    before.dev === opened.dev,
    before.ino === opened.ino,
    before.size === opened.size,
  ].every(Boolean);
  if (!valid) throw new Error(message);
}

function assertPortableFileStable(
  bytes: number,
  opened: Stats,
  after: Stats,
  current: Stats,
  message: string,
): void {
  const stable = [
    bytes === opened.size,
    after.dev === opened.dev,
    after.ino === opened.ino,
    after.size === opened.size,
    after.mtimeMs === opened.mtimeMs,
    current.dev === opened.dev,
    current.ino === opened.ino,
    current.size === opened.size,
    current.mtimeMs === opened.mtimeMs,
  ].every(Boolean);
  if (!stable) throw new Error(message);
}

function assertPortableValidationDeadline(deadline: number): void {
  if (Date.now() > deadline) {
    throw Object.assign(new Error("portable validation timed out"), { code: "ETIMEDOUT" });
  }
}

function sha256PortableFile(path: string, message: string, deadline: number): string {
  let descriptor: number;
  try {
    descriptor = openSync(path, PORTABLE_READ_FLAGS);
  } catch (error) {
    throw new Error(message, { cause: error });
  }
  try {
    const before = lstatSync(path);
    const opened = fstatSync(descriptor);
    assertPortableFileOpened(before, opened, message);
    if (opened.size > MAX_ROOT_LAUNCHER_BYTES) throw new Error(message);
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(PORTABLE_FILE_READ_BYTES);
    let bytes = 0;
    for (;;) {
      assertPortableValidationDeadline(deadline);
      const read = readSync(descriptor, buffer, 0, buffer.byteLength, null);
      if (read === 0) break;
      bytes += read;
      if (bytes > opened.size) throw new Error(message);
      hash.update(buffer.subarray(0, read));
    }
    assertPortableValidationDeadline(deadline);
    const after = fstatSync(descriptor);
    const current = lstatSync(path);
    assertPortableFileStable(bytes, opened, after, current, message);
    return hash.digest("hex");
  } finally {
    closeSync(descriptor);
  }
}

function requireWindowsGenerationDirectories(layout: PortableLayout): void {
  const paths = [
    join(layout.installRoot, ".portable"),
    join(layout.installRoot, ".portable", "generations"),
    layout.resourceRoot,
    layout.appRoot,
    join(layout.resourceRoot, "runtime"),
    join(layout.resourceRoot, "runtime", "node"),
    join(layout.resourceRoot, "runtime", "native"),
  ];
  for (const path of paths) {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry === undefined) throw new Error("portable Windows generation path is unavailable");
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      throw new Error("portable Windows generation path is unsafe");
    }
  }
}

function validateWindowsGenerationLayout(
  layout: PortableLayout,
  manifest: Extract<SetupManifest, { readonly schemaVersion: 2 }>,
  deadline: number,
  securityLogSink?: SecurityLogSink,
): void {
  requireWindowsGenerationDirectories(layout);
  attestPortableTreeKht1Sync(
    layout.resourceRoot,
    manifest.windowsGeneration.treeSha256,
    deadline,
    securityLogSink,
  );
  assertPortableValidationDeadline(deadline);
  assertPortableFilePresent(layout.runtimeSupervisorPath, "missing portable runtime supervisor");
  if (
    sha256PortableFile(layout.primaryLauncherPath, "portable root launcher is unsafe", deadline) !==
    manifest.windowsGeneration.launcherSha256
  ) {
    throw new Error("portable root launcher digest mismatch");
  }
  const supportLauncher = join(layout.installRoot, "support", "keiko-support.cmd");
  if (
    readPortableFileExact(
      supportLauncher,
      "portable Windows support launcher is not canonical",
      Buffer.byteLength(WINDOWS_SUPPORT_LAUNCHER, "utf8"),
      deadline,
    ).toString("utf8") !== WINDOWS_SUPPORT_LAUNCHER
  ) {
    throw new Error("portable Windows support launcher is not canonical");
  }
  assertPortableValidationDeadline(deadline);
  if (
    existsSync(join(layout.installRoot, "app")) ||
    existsSync(join(layout.installRoot, "runtime"))
  ) {
    throw new Error("portable Windows generation layout contains legacy payload copies");
  }
}

function validateAppPackage(path: string, expectedVersion: string): void {
  const appPackage = JSON.parse(
    readPortableFile(path, "portable app package metadata is unsafe").toString("utf8"),
  ) as unknown;
  if (!isRecord(appPackage) || appPackage.name !== PACKAGE_NAME) {
    throw new Error("portable app package name mismatch");
  }
  if (appPackage.version !== expectedVersion) {
    throw new Error("portable app package version mismatch");
  }
}

function parseStableVersion(value: string): StableVersion | undefined {
  const match = STABLE_SEMVER_RE.exec(value);
  const major = match?.[1];
  const minor = match?.[2];
  const patch = match?.[3];
  if (major === undefined || minor === undefined || patch === undefined) return undefined;
  return { major: Number(major), minor: Number(minor), patch: Number(patch) };
}

function compareStableVersions(left: string, right: string): number {
  const a = parseStableVersion(left);
  const b = parseStableVersion(right);
  if (a === undefined || b === undefined) {
    throw new Error("portable upgrade requires stable semver versions");
  }
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

export function portableSourceIsNewer(
  source: ValidatedPortableRoot,
  current: ValidatedPortableRoot,
): boolean {
  return compareStableVersions(source.manifest.packageVersion, current.manifest.packageVersion) > 0;
}

export function portableSourceCanReplaceManaged(
  source: ValidatedPortableRoot,
  current: ValidatedPortableRoot,
): boolean {
  const versionComparison = compareStableVersions(
    source.manifest.packageVersion,
    current.manifest.packageVersion,
  );
  if (versionComparison > 0) return true;
  return (
    versionComparison === 0 && source.manifest.platformTarget !== current.manifest.platformTarget
  );
}

export function sameRealPath(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return resolve(left) === resolve(right);
  }
}

// KEIKO-0901: bounded copy budgets. The previous recursive copyTreeSafe had no depth,
// entry-count, or byte cap, so a hostile portable payload (deep symlink-free directory
// tree, huge fanout, or a compressed-but-expands-catastrophically archive) could OOM
// the CLI or exhaust the recursion stack. Each bound throws a named Error that
// setupPortable's existing catch converts into a fail-closed registration, matching
// how "unsafe links" / "unsupported filesystem entries" already surface.
const PORTABLE_PAYLOAD_MAX_DEPTH = 32;
// #2906 round 3 (comment 3865273684): 1,000,000 was itself an impractical CPU/inode ceiling —
// enforcing it still meant walking (and inode-allocating) up to a million entries before
// refusing. 200,000 is a realistically derived cap: this repo's own full development
// `node_modules` (every workspace's devDependencies included, never itself a copy source) tops
// out at ~34,000 files, and the payload this function actually copies is the ALREADY-PRUNED
// `portable:stage` runtime (bundleDependencies only) — a small fraction of that. 200,000 keeps
// ~6x headroom over the measured upper bound while cutting the worst-case enumeration/copy work
// by 5x.
const PORTABLE_PAYLOAD_MAX_ENTRIES = 200_000;
const PORTABLE_PAYLOAD_MAX_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB

interface PortableCopyBudget {
  entries: number;
  bytes: number;
}

// #2906 round 3 (comment 3865273684) / KEIKO-0901 test seam: overridable ONLY through
// _copyTreeSafeForTests below — every production call site uses DEFAULT_PORTABLE_COPY_LIMITS —
// so entry-count and cumulative-byte regressions can exercise the cap-exceeded path with a
// handful of small fixtures instead of hundreds of thousands of files or gigabytes of data.
interface PortableCopyLimits {
  readonly maxEntries: number;
  readonly maxBytes: number;
}

const DEFAULT_PORTABLE_COPY_LIMITS: PortableCopyLimits = {
  maxEntries: PORTABLE_PAYLOAD_MAX_ENTRIES,
  maxBytes: PORTABLE_PAYLOAD_MAX_BYTES,
};

// KEIKO-0901 test seam: exported under an underscore prefix so unit tests can exercise
// the depth/entry/byte cap directly without setting up the full setupPortable pipeline.
// Not part of the CLI's advertised public surface — production callers use setupPortable
// or upgradeManagedInstall.
export function _copyTreeSafeForTests(
  source: string,
  destination: string,
  limits: PortableCopyLimits = DEFAULT_PORTABLE_COPY_LIMITS,
): void {
  copyTreeBounded(source, destination, 0, { entries: 0, bytes: 0 }, limits);
}

function copyTreeSafe(source: string, destination: string): void {
  copyTreeBounded(source, destination, 0, { entries: 0, bytes: 0 }, DEFAULT_PORTABLE_COPY_LIMITS);
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

// #2906 round 3 (comment 3865273684): streams directory entries with opendirSync/readSync
// instead of materializing the full listing (the previous readdirSafe read the ENTIRE directory
// into an array via readdirSync before this loop ever incremented the budget, so a hostile
// huge-fanout directory could exhaust memory before the entry-count guard was ever evaluated).
// Each entry is fed to copyTreeBounded — and therefore counted against the budget — as soon as
// it is read, so enumeration itself aborts the instant the cap is exceeded rather than after
// the whole directory has been read into memory.
function copyDirectoryEntriesBounded(
  source: string,
  destination: string,
  depth: number,
  budget: PortableCopyBudget,
  limits: PortableCopyLimits,
): void {
  let dir: ReturnType<typeof opendirSync>;
  try {
    dir = opendirSync(source);
  } catch (error) {
    // Matches readdirSafe's original tolerance: a directory that vanished between the caller's
    // lstatSync and this open (or was never there) has nothing to copy — not a hard failure.
    if (isEnoent(error)) return;
    throw error;
  }
  try {
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
      copyTreeBounded(
        join(source, entry.name),
        join(destination, entry.name),
        depth + 1,
        budget,
        limits,
      );
    }
  } finally {
    dir.closeSync();
  }
}

function copyTreeBounded(
  source: string,
  destination: string,
  depth: number,
  budget: PortableCopyBudget,
  limits: PortableCopyLimits,
): void {
  if (depth > PORTABLE_PAYLOAD_MAX_DEPTH) {
    throw new Error(
      `portable payload exceeds maximum depth (${String(PORTABLE_PAYLOAD_MAX_DEPTH)})`,
    );
  }
  budget.entries += 1;
  if (budget.entries > limits.maxEntries) {
    throw new Error(`portable payload exceeds maximum entry count (${String(limits.maxEntries)})`);
  }
  const file = lstatSync(source);
  if (file.isSymbolicLink()) throw new Error("portable payload contains unsafe links");
  if (file.isDirectory()) {
    mkdirSync(destination, { recursive: true });
    copyDirectoryEntriesBounded(source, destination, depth, budget, limits);
    return;
  }
  if (!file.isFile()) throw new Error("portable payload contains unsupported filesystem entries");
  if (file.nlink > 1) throw new Error("portable payload contains unsafe links");
  budget.bytes += file.size;
  if (budget.bytes > limits.maxBytes) {
    throw new Error(
      `portable payload exceeds maximum cumulative size (${String(limits.maxBytes)} bytes)`,
    );
  }
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(source, destination);
}

function promoteToManaged(
  target: PortableTarget,
  source: PortableLayout,
  managedRoot: string,
  stateDir: string,
  dryRun: boolean,
): PortableLayout {
  assertManagedRootAllowed(managedRoot, stateDir, target);
  if (sameRealPath(source.installRoot, managedRoot)) return source;
  if (existsSync(managedRoot)) throw new Error("managed install root already exists");
  if (dryRun) return layoutFor(target, managedRoot);
  mkdirSync(dirname(managedRoot), { recursive: true, mode: 0o755 });
  const stagingRoot = mkdtempSync(join(dirname(managedRoot), ".keiko-portable-setup-"));
  const stagedTarget = join(stagingRoot, basename(managedRoot));
  try {
    copyTreeSafe(source.installRoot, stagedTarget);
    atomicPublishTreeSwap(stagedTarget, managedRoot, { rename: renameSync });
    return validatePortableRoot(target, managedRoot).layout;
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }
}

export function validatePortableRoot(
  target: PortableTarget,
  root: string,
  securityLogSink?: SecurityLogSink,
): ValidatedPortableRoot {
  const deadline = Date.now() + PORTABLE_OPERATION_TIMEOUT_MS;
  const rootLayout = layoutFor(target, root);
  if (statSync(rootLayout.setupManifestPath, { throwIfNoEntry: false }) === undefined)
    throw new Error("portable setup manifest is unavailable");
  const manifest = parseSetupManifest(rootLayout.setupManifestPath);
  validateSetupManifest(manifest, target);
  const layout = layoutForSetupManifest(target, root, manifest);
  validateLayout(layout, manifest, deadline, securityLogSink);
  return { layout, manifest };
}

function validatePortableInputRoot(
  input: {
    readonly target: PortableTarget;
    readonly securityLogSink?: SecurityLogSink | undefined;
  },
  root: string,
): ValidatedPortableRoot {
  return validatePortableRoot(input.target, root, input.securityLogSink);
}

function assertPortableInputManagedRoot(input: {
  readonly managedRoot: string;
  readonly stateDir: string;
  readonly target: PortableTarget;
  readonly securityLogSink?: SecurityLogSink | undefined;
}): void {
  assertManagedRootAllowed(input.managedRoot, input.stateDir, input.target, input.securityLogSink);
}

function createPortableUpgradePaths(
  target: PortableTarget,
  managedRoot: string,
  stateDir: string,
): PortableUpgradePaths {
  assertManagedRootAllowed(managedRoot, stateDir, target);
  const parent = dirname(managedRoot);
  mkdirSync(parent, { recursive: true, mode: 0o755 });
  const stagingRoot = mkdtempSync(join(parent, ".keiko-portable-upgrade-"));
  const backupRoot = mkdtempSync(join(parent, ".keiko-previous-"));
  return {
    managedRoot,
    stagingRoot,
    stagedTarget: join(stagingRoot, basename(managedRoot)),
    backupRoot,
    backupTarget: join(backupRoot, basename(managedRoot)),
  };
}

function restoreManagedUpgrade(
  paths: PortableUpgradePaths,
  promoted: boolean,
): { readonly restored: true } | { readonly restored: false; readonly cause: unknown } {
  return withCwdOutsideTree(paths.managedRoot, () => restoreManagedUpgradeInside(paths, promoted));
}

function restoreManagedUpgradeInside(
  paths: PortableUpgradePaths,
  promoted: boolean,
): { readonly restored: true } | { readonly restored: false; readonly cause: unknown } {
  try {
    if (promoted) rmSync(paths.managedRoot, { recursive: true, force: true });
    if (existsSync(paths.backupTarget) && !existsSync(paths.managedRoot)) {
      atomicPublishTreeSwap(paths.backupTarget, paths.managedRoot, { rename: renameSync });
    }
    if (!existsSync(paths.managedRoot) || existsSync(paths.backupTarget)) {
      return { restored: false, cause: new Error("portable rollback could not be verified") };
    }
    return { restored: true };
  } catch (error) {
    return { restored: false, cause: error };
  }
}

function cleanupPortableUpgrade(paths: PortableUpgradePaths, removeBackup: boolean): void {
  rmSync(paths.stagingRoot, { recursive: true, force: true });
  if (removeBackup) rmSync(paths.backupRoot, { recursive: true, force: true });
}

function promoteStagedUpgrade(
  input: PortableManagedReplacementInput,
  stagedSource: ValidatedPortableRoot,
  paths: PortableUpgradePaths,
  verifyCurrent?: () => void,
): PortableLayout {
  return withCwdOutsideTree(paths.managedRoot, () =>
    swapStagedUpgrade(input, stagedSource, paths, verifyCurrent),
  );
}

function swapStagedUpgrade(
  input: PortableManagedReplacementInput,
  stagedSource: ValidatedPortableRoot,
  paths: PortableUpgradePaths,
  verifyCurrent?: () => void,
): PortableLayout {
  let moved = false;
  let promoted = false;
  try {
    if (verifyCurrent !== undefined) verifyCurrent();
    atomicPublishTreeSwap(paths.managedRoot, paths.backupTarget, {
      rename: renameSync,
      ...(input.securityLogSink !== undefined ? { securityLogSink: input.securityLogSink } : {}),
    });
    moved = true;
    atomicPublishTreeSwap(paths.stagedTarget, paths.managedRoot, {
      rename: renameSync,
      ...(input.securityLogSink !== undefined ? { securityLogSink: input.securityLogSink } : {}),
    });
    promoted = true;
    const layout = validatePortableInputRoot(input, paths.managedRoot).layout;
    finalizeManagedSetup(
      {
        target: input.target,
        portableRoot: input.source.layout.installRoot,
        managedRoot: input.managedRoot,
        stateDir: input.stateDir,
        dryRun: false,
        env: input.env,
        home: input.home,
        securityLogSink: input.securityLogSink,
      },
      layout,
      stagedSource.manifest,
      input.now,
      input.io,
    );
    return layout;
  } catch (error) {
    if (moved) {
      const rollback = restoreManagedUpgrade(paths, promoted);
      if (!rollback.restored) {
        throw new PortableUpgradeRollbackError(paths.backupRoot, error, rollback.cause);
      }
    }
    throw error;
  }
}

function recoverFailedManagedInstall(
  input: PortableManagedReplacementInput,
  verifyCurrent: () => void,
): PortableLayout {
  const paths = createPortableUpgradePaths(input.target, input.managedRoot, input.stateDir);
  let removeBackup = true;
  try {
    copyTreeSafe(input.source.layout.installRoot, paths.stagedTarget);
    const stagedSource = validatePortableInputRoot(input, paths.stagedTarget);
    return promoteStagedUpgrade(input, stagedSource, paths, verifyCurrent);
  } catch (error) {
    if (error instanceof PortableUpgradeRollbackError) removeBackup = false;
    throw error;
  } finally {
    cleanupPortableUpgrade(paths, removeBackup);
  }
}

export function upgradeManagedInstall(input: PortableManagedUpgradeInput): PortableLayout {
  assertPortableInputManagedRoot(input);
  return withPortableSetupLocks(input, () => upgradeLockedManagedInstall(input));
}

function upgradeLockedManagedInstall(input: PortableManagedUpgradeInput): PortableLayout {
  requireAttestedManagedUpgradeCurrent(input);
  const paths = createPortableUpgradePaths(input.target, input.managedRoot, input.stateDir);
  let removeBackup = true;
  try {
    copyTreeSafe(input.source.layout.installRoot, paths.stagedTarget);
    const stagedSource = validatePortableInputRoot(input, paths.stagedTarget);
    const verifyCurrent = (): void => {
      requireAttestedManagedUpgradeCurrent(input);
    };
    return promoteStagedUpgrade(input, stagedSource, paths, verifyCurrent);
  } catch (error) {
    if (error instanceof PortableUpgradeRollbackError) removeBackup = false;
    throw error;
  } finally {
    cleanupPortableUpgrade(paths, removeBackup);
  }
}

function requireAttestedManagedUpgradeCurrent(
  input: PortableManagedUpgradeInput,
): ValidatedPortableRoot {
  const current = attestedRecordedManagedInstall(input.managedRoot, input.stateDir);
  if (current === undefined || inspectPortableManagedInstall(current.layout).issues.length > 0) {
    throw new Error("portable managed install changed before upgrade");
  }
  if (!portableSourceCanReplaceManaged(input.source, current)) {
    throw new Error("portable upgrade candidate must be newer than or target-corrective");
  }
  return current;
}

export function attestedManagedInstall(
  target: PortableTarget,
  managedRoot: string,
  stateDir: string,
): ValidatedPortableRoot | undefined {
  const registration = readManagedRegistration(stateDir);
  if (registration?.platformTarget !== target) return undefined;
  return attestedManagedLayout(registration, managedRoot, stateDir);
}

export function attestedRecordedManagedInstall(
  managedRoot: string,
  stateDir: string,
): ValidatedPortableRoot | undefined {
  const registration = readManagedRegistration(stateDir);
  if (registration === undefined) return undefined;
  return attestedManagedLayout(registration, managedRoot, stateDir);
}

export function attestedExistingPortableInstall(
  managedRoot: string,
  stateDir: string,
): ValidatedPortableRoot | undefined {
  for (const target of PORTABLE_TARGETS) {
    if (!managedRootAllowedForTarget(managedRoot, stateDir, target)) continue;
    const attested = attestedPortableRootForTarget(target, managedRoot);
    if (attested !== undefined) return attested;
  }
  return undefined;
}

function managedRootAllowedForTarget(
  managedRoot: string,
  stateDir: string,
  target: PortableTarget,
): boolean {
  try {
    assertManagedRootAllowed(managedRoot, stateDir, target);
    return true;
  } catch {
    return false;
  }
}

function attestedPortableRootForTarget(
  target: PortableTarget,
  managedRoot: string,
): ValidatedPortableRoot | undefined {
  if (!isPortableTarget(target)) return undefined;
  try {
    return validatePortableRoot(target, managedRoot);
  } catch {
    return undefined;
  }
}

export function attestedManagedRoot(
  target: PortableTarget,
  managedRoot: string,
  stateDir: string,
): PortableLayout | undefined {
  return attestedManagedInstall(target, managedRoot, stateDir)?.layout;
}

interface SetupPortableOptions {
  readonly target: PortableTarget;
  readonly portableRoot: string;
  readonly managedRoot: string;
  readonly stateDir: string;
  readonly dryRun: boolean;
  readonly env: EnvSource;
  readonly home: string;
  readonly securityLogSink?: SecurityLogSink | undefined;
}

const SILENT_IO: CliIo = {
  out: (_text: string): void => undefined,
  err: (_text: string): void => undefined,
};

function finalizeManagedSetup(
  options: SetupPortableOptions,
  layout: PortableLayout,
  manifest: SetupManifest,
  now: Date,
  io: CliIo,
): void {
  validatePortableRoot(options.target, layout.installRoot, options.securityLogSink);
  installNativeRegistration(
    layout,
    options.target,
    options.managedRoot,
    options.env,
    options.home,
    io,
    { securityLogSink: options.securityLogSink },
  );
  writeManagedRegistration({
    stateDir: options.stateDir,
    layout,
    manifest,
    env: options.env,
    home: options.home,
    now,
  });
}

function rollbackManagedSetup(layout: PortableLayout): void {
  try {
    removePortableManagedInstall(layout, SILENT_IO, false);
  } catch {
    // Best-effort rollback: setup still records a fail-closed state.
  }
}

function recordFailedSetup(options: SetupPortableOptions, now: Date, message: string): void {
  try {
    writeFailedRegistration(options.target, options.stateDir, now, message);
  } catch {
    // Refusing a symlinked state file must not turn setup failure into unsafe overwrite logic.
  }
}

function sameInstallRegistration(
  left: PortableInstallRegistration | undefined,
  right: PortableInstallRegistration | undefined,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function recordPreLockSetupFailure(
  options: SetupPortableOptions,
  registrationBeforeSetup: PortableInstallRegistration | undefined,
  now: Date,
  message: string,
): void {
  if (registrationBeforeSetup?.status === "managed") return;
  let managedRootAllowed = true;
  try {
    assertPortableInputManagedRoot(options);
  } catch {
    managedRootAllowed = false;
  }
  try {
    const record = (): void => {
      const current = readPortableInstallRegistration(options.stateDir);
      if (!sameInstallRegistration(current, registrationBeforeSetup)) return;
      recordFailedSetup(options, now, message);
    };
    if (managedRootAllowed) withPortableSetupLocks(options, record);
    else withPortableStateSetupLock(options.stateDir, record);
  } catch {
    // A concurrent owner or unsafe lock state takes precedence over recording stale failure state.
  }
}

function assertSamePathSetupAttested(options: SetupPortableOptions): void {
  const sourceInstallRoot = layoutFor(options.target, options.portableRoot).installRoot;
  if (!sameRealPath(sourceInstallRoot, options.managedRoot)) return;
  if (attestedManagedInstall(options.target, options.managedRoot, options.stateDir) !== undefined) {
    return;
  }
  // Owner-approved in-place adoption (0.3.0-beta.1): the canonical macOS install gesture drags
  // the bundle to /Applications BEFORE the first launch, so a pristine state dir plus a root that
  // passes full validation is a first run, not an attack. The #2966 pin is relocated, not
  // relaxed: adoption never happens over an EXISTING registration — re-binding a recorded install
  // identity to different bytes at the same path stays refused below, which is exactly what
  // detects post-attestation tampering — and validation is never waived, because setup continues
  // into validatePortableRoot and attests only what passes it. Presence is checked by FILE, not
  // by parse result: a malformed registration is an existing record in an untrusted state, and
  // treating it as pristine would let corrupting the state file reopen adoption over a tampered
  // root (fail closed; reviewer finding on #3026).
  if (!hasPortableInstallRegistration(options.stateDir)) return;
  throw new Error("existing same-path managed install root is not attested");
}

export function recoverableFailedManagedRoot(
  target: PortableTarget,
  managedRoot: string,
  stateDir: string,
): string | undefined {
  return attestedFailedManagedInstall(target, managedRoot, stateDir)?.layout.installRoot;
}

function failedManagedAttestation(
  registration: FailedSetupRegistration,
): ManagedSetupRegistration | undefined {
  if (
    registration.installRootPlatformTarget === undefined ||
    registration.setupManifestSha256 === undefined ||
    registration.installRootIdentitySha256 === undefined ||
    registration.launcherIdentitySha256 === undefined
  ) {
    return undefined;
  }
  if (!hasRecoverableFailedWindowsGeneration(registration)) return undefined;
  const windowsGeneration = registration.windowsGeneration;
  return {
    schemaVersion: windowsGeneration === undefined ? 1 : 2,
    status: "managed",
    updateEligible:
      registration.installRootPlatformTarget !== "windows-x64" || windowsGeneration !== undefined,
    platformTarget: registration.installRootPlatformTarget,
    packageVersion: registration.packageVersion,
    stable: registration.stable,
    setupManifestSha256: registration.setupManifestSha256,
    installRootIdentitySha256: registration.installRootIdentitySha256,
    launcherIdentitySha256: registration.launcherIdentitySha256,
    ...(windowsGeneration === undefined ? {} : { windowsGeneration }),
    updatedAt: registration.updatedAt,
  };
}

function hasRecoverableFailedWindowsGeneration(registration: FailedSetupRegistration): boolean {
  return (
    registration.windowsGeneration === undefined ||
    (registration.installRootPlatformTarget === "windows-x64" && registration.stable)
  );
}

function attestedFailedManagedInstall(
  target: PortableTarget,
  managedRoot: string,
  stateDir: string,
): ValidatedPortableRoot | undefined {
  const registration = readPortableInstallRegistration(stateDir);
  if (registration?.status !== "setup-failed" || registration.platformTarget !== target)
    return undefined;
  const attestation = failedManagedAttestation(registration);
  if (attestation === undefined) return undefined;
  try {
    assertManagedRootAllowed(managedRoot, stateDir, attestation.platformTarget);
    const current = validatePortableRoot(attestation.platformTarget, managedRoot);
    if (!registrationMatches(attestation, current.layout, current.manifest)) return undefined;
    if (inspectPortableManagedInstall(current.layout).issues.length > 0) return undefined;
    return current;
  } catch {
    return undefined;
  }
}

export function recoverableFailedWindowsManagedRoot(
  stateDir: string,
  env: EnvSource,
  home: string,
  options: PortableRegistrationOptions = {},
): string | undefined {
  for (const registeredExe of windowsRegisteredLauncherTargets(env, home, options)) {
    const recovered = recoverableFailedManagedRoot("windows-x64", dirname(registeredExe), stateDir);
    if (recovered !== undefined) return recovered;
  }
  return undefined;
}

function canRecoverFailedManagedInstall(options: SetupPortableOptions): boolean {
  if (!existsSync(options.managedRoot)) return false;
  return (
    recoverableFailedManagedRoot(options.target, options.managedRoot, options.stateDir) !==
    undefined
  );
}

export interface PortableMutationLockOptions {
  readonly target: PortableTarget;
  readonly managedRoot: string;
  readonly stateDir: string;
}

export function portableManagedSetupLockPath(target: PortableTarget, managedRoot: string): string {
  // Lock identity must not change when the managed root appears between concurrent callers.
  // Root policy rejects symlinked ancestors before mutation, so lexical normalization is both
  // deterministic and aligned with the path that callers were authorized to manage.
  const canonicalRoot = resolve(managedRoot);
  const identity = target === "windows-x64" ? canonicalRoot.toLowerCase() : canonicalRoot;
  const digest = createHash("sha256").update(identity, "utf8").digest("hex").slice(0, 24);
  return join(dirname(canonicalRoot), `.keiko-portable-setup-${digest}.lock`);
}

function portableSetupLockPaths(options: PortableMutationLockOptions): readonly string[] {
  return [
    ...new Set([
      join(options.stateDir, PORTABLE_SETUP_LOCK),
      portableManagedSetupLockPath(options.target, options.managedRoot),
    ]),
  ].sort(comparePortableSetupLockPaths);
}

function comparePortableSetupLockPaths(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

const PORTABLE_SETUP_LOCK_OWNER = "owner.json";
const OWNERLESS_STALE_LOCK_MS = 30 * 60 * 1000;

interface PortableSetupLockOwner {
  readonly schemaVersion: 1;
  readonly pid: number;
}

function portableSetupLockOwnerValue(value: unknown): PortableSetupLockOwner | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  if (!("schemaVersion" in value) || value.schemaVersion !== 1) return undefined;
  if (!("pid" in value) || typeof value.pid !== "number") return undefined;
  if (!Number.isSafeInteger(value.pid) || value.pid <= 0) return undefined;
  return value as PortableSetupLockOwner;
}

function portableSetupLockOwnerPath(path: string): string | undefined {
  const entries = readdirSync(path);
  if (entries.length !== 1 || entries[0] !== PORTABLE_SETUP_LOCK_OWNER) return undefined;
  const ownerPath = join(path, PORTABLE_SETUP_LOCK_OWNER);
  const ownerStat = lstatSync(ownerPath);
  if (!ownerStat.isFile() || ownerStat.isSymbolicLink()) return undefined;
  if (ownerStat.nlink !== 1 || ownerStat.size > 1024) return undefined;
  return ownerPath;
}

function readPortableSetupLockOwner(path: string): PortableSetupLockOwner | undefined {
  try {
    const ownerPath = portableSetupLockOwnerPath(path);
    if (ownerPath === undefined) return undefined;
    const value = JSON.parse(readFileSync(ownerPath, "utf8")) as unknown;
    return portableSetupLockOwnerValue(value);
  } catch {
    return undefined;
  }
}

function processIsAlive(pid: number): boolean {
  return isProcessAlive(pid);
}

interface StalePortableSetupLock {
  readonly device: number;
  readonly inode: number;
  readonly kind: "dead-owner" | "ownerless";
}

function stalePortableSetupLock(path: string): StalePortableSetupLock | undefined {
  const pathStat = lstatSync(path);
  if (!pathStat.isDirectory() || pathStat.isSymbolicLink()) return undefined;
  const entries = readdirSync(path);
  if (entries.length === 0) {
    if (Date.now() - pathStat.mtimeMs < OWNERLESS_STALE_LOCK_MS) return undefined;
    return { device: pathStat.dev, inode: pathStat.ino, kind: "ownerless" };
  }
  const owner = readPortableSetupLockOwner(path);
  if (owner === undefined || processIsAlive(owner.pid)) return undefined;
  return { device: pathStat.dev, inode: pathStat.ino, kind: "dead-owner" };
}

function samePortableSetupLock(
  left: StalePortableSetupLock,
  right: StalePortableSetupLock,
): boolean {
  return left.device === right.device && left.inode === right.inode && left.kind === right.kind;
}

function restoreClaimedPortableSetupLock(claimedPath: string, path: string): void {
  try {
    atomicPublishRename(claimedPath, path, { rename: renameSync });
  } catch {
    // Preserve the claimed directory when the canonical path was concurrently recreated.
  }
}

function reclaimPortableSetupLock(path: string): boolean {
  const claimedPath = `${path}.reclaim-${String(currentProcessId())}-${randomUUID()}`;
  let stale: StalePortableSetupLock;
  try {
    const inspected = stalePortableSetupLock(path);
    if (inspected === undefined) return false;
    stale = inspected;
    atomicPublishRename(path, claimedPath, { rename: renameSync });
  } catch {
    return false;
  }
  try {
    const claimed = stalePortableSetupLock(claimedPath);
    if (claimed === undefined || !samePortableSetupLock(stale, claimed)) {
      restoreClaimedPortableSetupLock(claimedPath, path);
      return false;
    }
    if (claimed.kind === "dead-owner") {
      rmSync(join(claimedPath, PORTABLE_SETUP_LOCK_OWNER), { force: true });
    }
    rmdirSync(claimedPath);
    return true;
  } catch {
    restoreClaimedPortableSetupLock(claimedPath, path);
    return false;
  }
}

function createPortableSetupLock(path: string): void {
  mkdirSync(path, { mode: 0o700 });
  try {
    writeFileSync(
      join(path, PORTABLE_SETUP_LOCK_OWNER),
      `${JSON.stringify({ schemaVersion: 1, pid: currentProcessId() })}\n`,
      { encoding: "utf8", flag: "wx", mode: 0o600 },
    );
  } catch (error) {
    try {
      rmdirSync(path);
    } catch {
      // Preserve an unexpected replacement rather than deleting it recursively.
    }
    throw error;
  }
}

function acquirePortableSetupLock(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    createPortableSetupLock(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      if (!reclaimPortableSetupLock(path)) throw new PortableSetupBusyError();
      try {
        createPortableSetupLock(path);
        return;
      } catch (retryError) {
        if ((retryError as NodeJS.ErrnoException).code === "EEXIST") {
          throw new PortableSetupBusyError();
        }
        throw retryError;
      }
    }
    throw error;
  }
}

function releasePortableSetupLocks(paths: readonly string[]): void {
  for (const path of [...paths].reverse()) {
    try {
      const owner = readPortableSetupLockOwner(path);
      if (owner?.pid !== currentProcessId()) continue;
      rmSync(join(path, PORTABLE_SETUP_LOCK_OWNER), { force: true });
      rmdirSync(path);
    } catch {
      // Refuse to recursively remove a replaced or non-empty lock artifact.
    }
  }
}

function acquirePortableSetupLocks(options: PortableMutationLockOptions): readonly string[] {
  const acquired: string[] = [];
  try {
    for (const path of portableSetupLockPaths(options)) {
      acquirePortableSetupLock(path);
      acquired.push(path);
    }
    return acquired;
  } catch (error) {
    releasePortableSetupLocks(acquired);
    throw error;
  }
}

function withPortableSetupLocks<T>(options: PortableMutationLockOptions, operation: () => T): T {
  const acquired = acquirePortableSetupLocks(options);
  try {
    return operation();
  } finally {
    releasePortableSetupLocks(acquired);
  }
}

function withPortableStateSetupLock<T>(stateDir: string, operation: () => T): T {
  const path = join(stateDir, PORTABLE_SETUP_LOCK);
  acquirePortableSetupLock(path);
  try {
    return operation();
  } finally {
    releasePortableSetupLocks([path]);
  }
}

export type PortableManagedUpgradeFn = (input: PortableManagedUpgradeInput) => PortableLayout;

export interface PortableManagedInspectionAllowance {
  readonly kind: "windows-generation-v1";
  readonly managedRoot: string;
  readonly activationId: string;
  readonly allowedResourceRoots: readonly string[];
}

export type PortableManagedInspectionFn = (
  layout: PortableLayout,
  allowance?: PortableManagedInspectionAllowance,
) => ManagedInstallScan;

const WINDOWS_GENERATION_RESOURCE_ROOT = /^\.portable\/generations\/[a-f0-9]{64}$/u;

function samePortableSetupLockScope(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((path, index) => path === right[index]);
}

function portableInspectionAllowanceRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("portable inspection allowance is malformed");
  }
  return value as Record<string, unknown>;
}

function portableInspectionResourceRoots(
  record: Record<string, unknown>,
  activationId: string,
): readonly string[] {
  const value = record.allowedResourceRoots;
  if (!Array.isArray(value) || value.length === 0 || value.length > 3) {
    throw new Error("portable inspection allowance resource roots are invalid");
  }
  const resourceRoots = (value as readonly unknown[]).map((resourceRoot) => {
    if (typeof resourceRoot !== "string") {
      throw new TypeError("portable inspection allowance resource roots are invalid");
    }
    return resourceRoot;
  });
  const incomingRoot = `.portable/generations/.incoming-${activationId}`;
  if (
    new Set(resourceRoots).size !== resourceRoots.length ||
    resourceRoots.some(
      (resourceRoot) =>
        !WINDOWS_GENERATION_RESOURCE_ROOT.test(resourceRoot) && resourceRoot !== incomingRoot,
    )
  ) {
    throw new Error("portable inspection allowance resource roots are invalid");
  }
  return resourceRoots;
}

function assertPortableInspectionLockScope(
  options: PortableMutationLockOptions,
  expectedLocks: readonly string[],
  layout: PortableLayout,
  managedRootValue: unknown,
): void {
  if (options.target !== "windows-x64" || layout.rootKind !== "windows-root") {
    throw new Error("portable inspection allowance requires a Windows managed install");
  }
  if (typeof managedRootValue !== "string") {
    throw new TypeError("portable inspection allowance managed root is invalid");
  }
  const managedRoot = resolve(options.managedRoot);
  const allowanceLocks = portableSetupLockPaths({
    target: options.target,
    managedRoot: managedRootValue,
    stateDir: options.stateDir,
  });
  if (
    resolve(managedRootValue) !== managedRoot ||
    resolve(layout.installRoot) !== managedRoot ||
    !samePortableSetupLockScope(allowanceLocks, expectedLocks)
  ) {
    throw new Error("portable inspection allowance does not match the managed lock scope");
  }
}

function portableInspectionActivationId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{32}$/u.test(value)) {
    throw new Error("portable inspection allowance activation is invalid");
  }
  return value;
}

function assertSelectedWindowsGenerationAllowed(
  layout: PortableLayout,
  resourceRoots: readonly string[],
): void {
  const selectedResourceRoot = relative(layout.installRoot, layout.resourceRoot).replaceAll(
    "\\",
    "/",
  );
  if (
    !WINDOWS_GENERATION_RESOURCE_ROOT.test(selectedResourceRoot) ||
    !resourceRoots.includes(selectedResourceRoot)
  ) {
    throw new Error("portable inspection allowance does not include the selected generation");
  }
}

function validatePortableInspectionAllowance(
  options: PortableMutationLockOptions,
  expectedLocks: readonly string[],
  layout: PortableLayout,
  allowance: PortableManagedInspectionAllowance,
): readonly string[] {
  const record = portableInspectionAllowanceRecord(allowance);
  if (record.kind !== "windows-generation-v1") {
    throw new Error("portable inspection allowance kind is invalid");
  }
  assertPortableInspectionLockScope(options, expectedLocks, layout, record.managedRoot);
  const activationId = portableInspectionActivationId(record.activationId);
  const resourceRoots = portableInspectionResourceRoots(record, activationId);
  assertSelectedWindowsGenerationAllowed(layout, resourceRoots);
  return resourceRoots;
}

export async function withPortableManagedMutation<T>(
  options: PortableMutationLockOptions,
  operation: (
    upgrade: PortableManagedUpgradeFn,
    inspect: PortableManagedInspectionFn,
  ) => Promise<T>,
): Promise<T> {
  const acquired = acquirePortableSetupLocks(options);
  const expectedLocks = portableSetupLockPaths(options);
  let active = true;
  const upgrade: PortableManagedUpgradeFn = (input) => {
    if (!active) throw new Error("portable upgrade lock capability is no longer active");
    const inputLocks = portableSetupLockPaths(input);
    if (!samePortableSetupLockScope(inputLocks, expectedLocks)) {
      throw new Error("portable upgrade lock scope does not match the managed install");
    }
    return upgradeLockedManagedInstall(input);
  };
  const inspect: PortableManagedInspectionFn = (layout, allowance) => {
    if (!active) throw new Error("portable inspection lock capability is no longer active");
    if (resolve(layout.installRoot) !== resolve(options.managedRoot)) {
      throw new Error("portable inspection lock scope does not match the managed install");
    }
    if (allowance === undefined) return inspectPortableManagedInstall(layout);
    const resourceRoots = validatePortableInspectionAllowance(
      options,
      expectedLocks,
      layout,
      allowance,
    );
    return inspectPortableManagedInstallWithAllowedWindowsGenerationRoots(layout, resourceRoots);
  };
  try {
    return await operation(upgrade, inspect);
  } finally {
    active = false;
    releasePortableSetupLocks(acquired);
  }
}

function assertFailedSetupRecoveryBound(options: SetupPortableOptions): void {
  const registration = readPortableInstallRegistration(options.stateDir);
  if (registration?.status !== "setup-failed") return;
  if (registration.platformTarget !== options.target) {
    throw new Error("failed managed install target does not match the requested target");
  }
  if (
    registration.installRootIdentitySha256 !== undefined &&
    existsSync(options.managedRoot) &&
    !canRecoverFailedManagedInstall(options)
  ) {
    throw new Error("failed managed install root does not match its recorded identity");
  }
}

interface PreparedPortableSetup {
  readonly layout: PortableLayout;
  readonly createdManagedInstall: boolean;
  readonly message: string;
}

function validateExistingManagedSetup(
  options: SetupPortableOptions,
  source: ValidatedPortableRoot,
  now: Date,
  io: CliIo,
): PreparedPortableSetup | undefined {
  if (options.dryRun || sameRealPath(source.layout.installRoot, options.managedRoot)) {
    return undefined;
  }
  const existing = attestedManagedInstall(options.target, options.managedRoot, options.stateDir);
  if (existing === undefined) return undefined;
  try {
    finalizeManagedSetup(options, existing.layout, existing.manifest, now, io);
  } catch (error) {
    throw new PortableManagedRegistrationRepairError(error);
  }
  return {
    layout: existing.layout,
    createdManagedInstall: false,
    message: "Keiko portable setup validated at managed root.\n",
  };
}

function recoverBoundFailedSetup(
  options: SetupPortableOptions,
  source: ValidatedPortableRoot,
  now: Date,
  io: CliIo,
): PreparedPortableSetup | undefined {
  if (
    options.dryRun ||
    sameRealPath(source.layout.installRoot, options.managedRoot) ||
    !canRecoverFailedManagedInstall(options)
  ) {
    return undefined;
  }
  return recoverLockedFailedSetup(options, source, now, io);
}

function recoverLockedFailedSetup(
  options: SetupPortableOptions,
  source: ValidatedPortableRoot,
  now: Date,
  io: CliIo,
): PreparedPortableSetup {
  const current = requireAttestedFailedManagedInstall(options);
  if (compareStableVersions(source.manifest.packageVersion, current.manifest.packageVersion) < 0) {
    throw new Error("portable recovery candidate must not be older than the managed install");
  }
  const verifyCurrent = (): void => {
    requireAttestedFailedManagedInstall(options);
  };
  return {
    layout: recoverFailedManagedInstall({ ...options, source, now, io }, verifyCurrent),
    createdManagedInstall: false,
    message: "Keiko portable setup recovered at managed root.\n",
  };
}

function requireAttestedFailedManagedInstall(options: SetupPortableOptions): ValidatedPortableRoot {
  const current = attestedFailedManagedInstall(
    options.target,
    options.managedRoot,
    options.stateDir,
  );
  if (current === undefined) throw new Error("failed managed install changed during recovery");
  return current;
}

function preparePortableSetup(
  options: SetupPortableOptions,
  source: ValidatedPortableRoot,
  now: Date,
  io: CliIo,
): PreparedPortableSetup {
  const existing = validateExistingManagedSetup(options, source, now, io);
  if (existing !== undefined) return existing;
  const recovered = recoverBoundFailedSetup(options, source, now, io);
  if (recovered !== undefined) return recovered;
  const layout = promoteToManaged(
    options.target,
    source.layout,
    options.managedRoot,
    options.stateDir,
    options.dryRun,
  );
  const createdManagedInstall =
    !options.dryRun && !sameRealPath(source.layout.installRoot, layout.installRoot);
  try {
    if (!options.dryRun) finalizeManagedSetup(options, layout, source.manifest, now, io);
  } catch (error) {
    if (createdManagedInstall) rollbackManagedSetup(layout);
    throw error;
  }
  return {
    layout,
    createdManagedInstall,
    message: `Keiko portable setup ready at ${options.dryRun ? "planned managed root" : "managed root"}.\n`,
  };
}

// PR-review follow-up (Codex thread 3771684322): refuse to proceed when the registration
// file exists but is corrupt. Without this guard a subsequent setup failure would rewrite
// the file with a new setup-failed record, erasing the locator and hashes the operator
// needs to recover the pre-existing managed installation. Extracted so setupPortable stays
// under the max-lines-per-function ceiling.
function refuseCorruptRegistration(options: SetupPortableOptions): void {
  if (!isPortableInstallRegistrationCorrupt(options.stateDir, options.securityLogSink)) return;
  throw new PortableSetupFailureRecordedError(
    new Error(
      "portable install registration is corrupt; repair or remove " +
        ".keiko/portable-install-state.json before retrying setup.",
    ),
  );
}

// With the run's log port, so that a refused path leaves its line before setup overwrites it.
function readSetupRegistration(
  options: SetupPortableOptions,
): PortableInstallRegistration | undefined {
  return readPortableInstallRegistration(options.stateDir, options.securityLogSink);
}

export function setupPortable(
  options: SetupPortableOptions,
  io: CliIo,
  now: Date,
): { readonly code: number; readonly layout: PortableLayout | undefined } {
  let managedLayout: PortableLayout | undefined;
  let createdManagedInstall = false;
  let registrationBeforeSetup: PortableInstallRegistration | undefined;
  try {
    refuseCorruptRegistration(options);
    registrationBeforeSetup = readSetupRegistration(options);
    assertSamePathSetupAttested(options);
    const source = validatePortableInputRoot(options, options.portableRoot);
    assertPortableInputManagedRoot(options);
    assertFailedSetupRecoveryBound(options);
    const prepared = options.dryRun
      ? preparePortableSetup(options, source, now, io)
      : withPortableSetupLocks(options, () => {
          try {
            return preparePortableSetup(options, source, now, io);
          } catch (error) {
            const original =
              error instanceof PortableManagedRegistrationRepairError ? error.original : error;
            const message = original instanceof Error ? original.message : "portable setup failed";
            if (!(error instanceof PortableManagedRegistrationRepairError)) {
              recordFailedSetup(options, now, message);
            }
            throw new PortableSetupFailureRecordedError(original);
          }
        });
    managedLayout = prepared.layout;
    createdManagedInstall = prepared.createdManagedInstall;
    io.out(prepared.message);
    return { code: 0, layout: managedLayout };
  } catch (error) {
    const original = error instanceof PortableSetupFailureRecordedError ? error.original : error;
    const message = original instanceof Error ? original.message : "portable setup failed";
    if (createdManagedInstall && managedLayout !== undefined) rollbackManagedSetup(managedLayout);
    if (
      !options.dryRun &&
      !(error instanceof PortableSetupFailureRecordedError) &&
      !(original instanceof PortableSetupBusyError)
    ) {
      recordPreLockSetupFailure(options, registrationBeforeSetup, now, message);
    }
    io.err(`keiko portable setup: ${message}\n`);
    return { code: 1, layout: undefined };
  }
}

function candidateManagedRoots(
  registration: PortableInstallRegistration,
  env: EnvSource,
  home: string,
  options: PortableRegistrationOptions,
): readonly string[] {
  const target = registration.platformTarget;
  const roots = new Set<string>([defaultManagedRoot(target, env, home)]);
  const hintedRoot = resolveManagedRootLocator(registration, home);
  if (hintedRoot !== undefined) roots.add(hintedRoot);
  if (target !== "windows-x64") return [...roots];
  for (const registeredExe of windowsRegisteredLauncherTargets(env, home, options)) {
    roots.add(dirname(registeredExe));
  }
  return [...roots];
}

function windowsRegisteredLauncherTargets(
  env: EnvSource,
  home: string,
  options: PortableRegistrationOptions,
): readonly string[] {
  return [
    windowsStartMenuRegistrationPath(env, home),
    windowsLegacyStartMenuRegistrationPath(env, home),
  ]
    .map((path) => parseWindowsStartMenuRegistration(path, env, options))
    .filter((path): path is string => path !== undefined);
}

function resolveManagedRootLocator(
  registration: PortableInstallRegistration,
  home: string,
): string | undefined {
  if (registration.status !== "managed") return undefined;
  return resolveManagedRootPath(registration.managedRootLocator, home);
}

// Recovery may temporarily see a different launcher or setup manifest. Match only the registered
// root identity here and let the recovery owner validate the WAL against that exact root. A
// usable launcher still requires full attestation after recovery.
export function recordedPortableRecoveryRoot(
  registration: PortableInstallRegistration,
  stateDir: string,
  home: string,
): string | undefined {
  const root = resolveManagedRootLocator(registration, home);
  if (
    root === undefined ||
    !managedRootAllowedForTarget(root, stateDir, registration.platformTarget)
  )
    return undefined;
  return registration.installRootIdentitySha256 === portableInstallRootIdentityForRemoval(root)
    ? root
    : undefined;
}

function resolveManagedRootPath(
  locator: ManagedRootLocator | undefined,
  home: string,
): string | undefined {
  if (locator === undefined || locator.kind === "default") return undefined;
  return locator.kind === "home-relative" ? resolve(home, locator.path) : resolve(locator.path);
}

function portableAttestationAvailabilityError(error: unknown): Error | undefined {
  if (!(error instanceof Error)) return undefined;
  if (error instanceof WindowsLocalVolumeError && error.verdict === "unverifiable") return error;
  if (error instanceof PortableTreeAttestationError && error.kind === "timeout") {
    return Object.assign(new Error("portable attestation timed out"), { code: "ETIMEDOUT" });
  }
  const code = (error as NodeJS.ErrnoException).code;
  if (code !== undefined && code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP")
    return error;
  return portableAttestationAvailabilityError(error.cause);
}

function attestedManagedLayout(
  registration: ManagedSetupRegistration,
  managedRoot: string,
  stateDir: string,
  options: PortableRegistrationOptions = {},
): { readonly layout: PortableLayout; readonly manifest: SetupManifest } | undefined {
  try {
    assertManagedRootAllowed(managedRoot, stateDir, registration.platformTarget);
    const { layout, manifest } = validatePortableRoot(registration.platformTarget, managedRoot);
    return registrationMatches(registration, layout, manifest) ? { layout, manifest } : undefined;
  } catch (error) {
    const unavailable = portableAttestationAvailabilityError(error);
    if (unavailable !== undefined) options.onAttestationError?.(unavailable);
    return undefined;
  }
}

interface AttestedPortableInstall {
  readonly registration: PortableInstallRegistration;
  readonly target: PortableTarget;
  readonly managedRoot: string | undefined;
  readonly layout: PortableLayout | undefined;
  readonly manifest: SetupManifest | undefined;
}

export function attestedPortableInstallRecord(
  stateDir: string,
  env: EnvSource,
  home: string,
  options: PortableRegistrationOptions = {},
): AttestedPortableInstall | undefined {
  const registration = readPortableInstallRegistration(stateDir, options.securityLogSink);
  return registration === undefined
    ? undefined
    : attestPortableInstallRegistration(registration, stateDir, env, home, options);
}

/** Attests an already read registration against the payload without reading state again. */
export function attestPortableInstallRegistration(
  registration: PortableInstallRegistration,
  stateDir: string,
  env: EnvSource,
  home: string,
  options: PortableRegistrationOptions = {},
): AttestedPortableInstall {
  if (registration.status !== "managed") {
    return {
      registration,
      target: registration.platformTarget,
      managedRoot: undefined,
      layout: undefined,
      manifest: undefined,
    };
  }
  for (const managedRoot of candidateManagedRoots(registration, env, home, options)) {
    const attested = attestedManagedLayout(registration, managedRoot, stateDir, options);
    if (attested !== undefined) {
      return {
        registration,
        target: registration.platformTarget,
        managedRoot,
        layout: attested.layout,
        manifest: attested.manifest,
      };
    }
  }
  return {
    registration,
    target: registration.platformTarget,
    managedRoot: undefined,
    layout: undefined,
    manifest: undefined,
  };
}

// A candidate that is not allowed, absent or bound to another installation is skipped; a setup
// manifest that exists but cannot be read is an error the person must see, not a silent mismatch.
function resumedManagedLayout(
  registration: ManagedSetupRegistration,
  managedRoot: string,
  stateDir: string,
): { readonly layout: PortableLayout; readonly manifest: SetupManifest } | undefined {
  const target = registration.platformTarget;
  if (!managedRootAllowedForTarget(managedRoot, stateDir, target)) return undefined;
  const rootLayout = layoutFor(target, managedRoot);
  if (!existsSync(rootLayout.setupManifestPath)) return undefined;
  const manifest = parseSetupManifest(rootLayout.setupManifestPath);
  validateSetupManifest(manifest, target);
  const layout = layoutForSetupManifest(target, managedRoot, manifest);
  return registrationResumeMatches(registration, layout, manifest)
    ? { layout, manifest }
    : undefined;
}

// An installation whose setup manifest is gone, or whose root is gone altogether: a removal that
// was interrupted after its identity files. The registration still binds the root by its identity
// digest, so a candidate whose identity differs is some other folder.
function goneManagedLayout(
  registration: ManagedSetupRegistration,
  managedRoot: string,
  stateDir: string,
  journal: UninstallJournal,
): PortableLayout | undefined {
  const target = registration.platformTarget;
  if (!managedRootAllowedForTarget(managedRoot, stateDir, target)) return undefined;
  const rootLayout = layoutFor(target, managedRoot);
  if (existsSync(rootLayout.setupManifestPath)) return undefined;
  const exact = portableInstallRootIdentityForRemoval(managedRoot);
  // On Windows the same folder is spelled with different letter case by different records; the
  // journal's folded identity was taken while the root existed.
  const folded =
    target === "windows-x64" &&
    portableInstallRootFoldedSha256(managedRoot) === journal.installRootFoldedSha256;
  return exact === registration.installRootIdentitySha256 || folded ? rootLayout : undefined;
}

export interface ResumedPortableInstallRecord {
  readonly registration: PortableInstallRegistration;
  readonly target: PortableTarget;
  readonly managedRoot: string;
  readonly layout: PortableLayout;
  /** `files-remaining`: attested by its setup manifest; `installation-gone`: no manifest left. */
  readonly state: "files-remaining" | "installation-gone";
}

function journalMatchesRegistration(
  journal: UninstallJournal,
  registration: ManagedSetupRegistration,
): boolean {
  return (
    journal.platformTarget === registration.platformTarget &&
    journal.setupManifestSha256 === registration.setupManifestSha256 &&
    journal.installRootIdentitySha256 === registration.installRootIdentitySha256
  );
}

function findResumed(
  registration: ManagedSetupRegistration,
  roots: readonly string[],
  stateDir: string,
  journal: UninstallJournal,
): ResumedPortableInstallRecord | undefined {
  const target = registration.platformTarget;
  for (const managedRoot of roots) {
    const resumed = resumedManagedLayout(registration, managedRoot, stateDir);
    if (resumed !== undefined) {
      const { layout } = resumed;
      return { registration, target, managedRoot, layout, state: "files-remaining" };
    }
  }
  for (const managedRoot of roots) {
    const layout = goneManagedLayout(registration, managedRoot, stateDir, journal);
    if (layout !== undefined) {
      return { registration, target, managedRoot, layout, state: "installation-gone" };
    }
  }
  return undefined;
}

/**
 * The installation a first `keiko uninstall` left partly removed, found through the journal that
 * run wrote before its first deletion. The ordinary attestation cannot succeed any more: it needs
 * the files that run already removed (a Windows generation's tree digest breaks with the first
 * one). What remains bound is the registration: its setup manifest digest, its root identity and
 * its Windows generation. The journal must carry the same digests, and the caller still inspects
 * every entry against the payload rules, so a foreign entry stays refused. When even the setup
 * manifest is gone (the removal had reached its last files, or the root itself), the registration's
 * root identity alone binds the candidate, and the caller removes only empty folders and the
 * registration artifacts.
 */
export function resumedPortableInstallRecord(
  stateDir: string,
  env: EnvSource,
  home: string,
  journal: UninstallJournal,
  options: PortableRegistrationOptions = {},
): ResumedPortableInstallRecord | undefined {
  const registration = readPortableInstallRegistration(stateDir, options.securityLogSink);
  if (registration?.status !== "managed" || !journalMatchesRegistration(journal, registration)) {
    return undefined;
  }
  return findResumed(
    registration,
    candidateManagedRoots(registration, env, home, options),
    stateDir,
    journal,
  );
}

export function statusPortable(
  options: {
    readonly target: PortableTarget;
    readonly portableRoot: string;
    readonly managedRoot: string;
    readonly stateDir: string;
  },
  io: CliIo,
): number {
  try {
    const { layout, manifest } = validatePortableRoot(options.target, options.portableRoot);
    const managedLayout = attestedManagedRoot(
      options.target,
      options.managedRoot,
      options.stateDir,
    );
    const status: SetupStatus =
      managedLayout !== undefined && sameRealPath(layout.installRoot, managedLayout.installRoot)
        ? "managed"
        : "unmanaged";
    io.out(
      JSON.stringify(
        {
          schemaVersion: 1,
          status,
          updateEligible: status === "managed",
          platformTarget: manifest.platformTarget,
          packageVersion: manifest.packageVersion,
        },
        null,
        2,
      ) + "\n",
    );
    return 0;
  } catch (error) {
    io.err(`keiko portable status: ${error instanceof Error ? error.message : "unavailable"}\n`);
    return 1;
  }
}
