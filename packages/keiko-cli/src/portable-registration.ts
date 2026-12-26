import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  atomicPublishRename,
  WINDOWS_ATOMIC_RENAME_BACKOFF_MS,
} from "@oscharko-dev/keiko-security/fs-atomic-rename";
import {
  REGISTRATION_FILE,
  defaultManagedRoot,
  isPortableTarget,
  parseWindowsGenerationBinding,
  type PortableLayout,
  type PortableTarget,
  type SetupManifest,
  type SetupStatus,
  type WindowsGenerationBinding,
} from "./portable-shared.js";
import { firstLinkOn, isNetworkPath } from "./launcher-paths.js";
import { emitStatePathRefusal } from "./security-log.js";
import type { SecurityLogSink } from "@oscharko-dev/keiko-security";
import { readSmallStateFile } from "./small-state-file.js";
import { STAGING_OWNERSHIP_MARKER } from "./state-paths.js";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";

interface SetupRegistrationBase {
  readonly schemaVersion: 1 | 2;
  readonly status: SetupStatus;
  readonly updateEligible: boolean;
  readonly platformTarget: PortableTarget;
  readonly packageVersion: string;
  readonly stable: boolean;
  readonly updatedAt: string;
}

export interface ManagedSetupRegistration extends SetupRegistrationBase {
  readonly status: "managed";
  readonly updateEligible: boolean;
  readonly managedRootLocator?: ManagedRootLocator | undefined;
  readonly setupManifestSha256?: string | undefined;
  readonly installRootIdentitySha256?: string | undefined;
  readonly launcherIdentitySha256?: string | undefined;
  readonly windowsGeneration?: WindowsGenerationBinding | undefined;
}

export interface FailedSetupRegistration extends SetupRegistrationBase {
  readonly schemaVersion: 1;
  readonly status: "setup-failed";
  readonly updateEligible: false;
  readonly failureReason?: string | undefined;
  readonly installRootPlatformTarget?: PortableTarget | undefined;
  readonly setupManifestSha256?: string | undefined;
  readonly installRootIdentitySha256?: string | undefined;
  readonly launcherIdentitySha256?: string | undefined;
  readonly windowsGeneration?: WindowsGenerationBinding | undefined;
}

export type PortableInstallRegistration = ManagedSetupRegistration | FailedSetupRegistration;
export type ManagedRootLocator =
  | { readonly kind: "default" }
  | { readonly kind: "home-relative"; readonly path: string }
  | { readonly kind: "absolute-local"; readonly path: string };

const WINDOWS_DRIVE_ABSOLUTE_PATH = /^[A-Za-z]:[\\/]/;
const SHA256_RE = /^[0-9a-f]{64}$/u;
const STABLE_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const WINDOWS_REGISTRATION_V2_KEYS = [
  "schemaVersion",
  "status",
  "updateEligible",
  "platformTarget",
  "packageVersion",
  "stable",
  "managedRootLocator",
  "setupManifestSha256",
  "installRootIdentitySha256",
  "launcherIdentitySha256",
  "windowsGeneration",
  "updatedAt",
] as const;
const WINDOWS_GENERATION_KEYS = [
  "schemaVersion",
  "resourceRoot",
  "treeHashSchema",
  "treeSha256",
  "launcherPath",
  "launcherSha256",
] as const;

const SETUP_FAILURE_REASON_PATTERNS = [
  [".keiko runtime state", "managed-root-state-conflict"],
  ["temporary directory", "managed-root-temporary"],
  ["symlink", "managed-root-symlink"],
  ["already exists", "managed-root-exists"],
  ["setup manifest", "setup-manifest-invalid"],
  ["package", "app-package-invalid"],
  ["runtime", "runtime-invalid"],
  ["launcher", "launcher-invalid"],
  ["unsafe links", "portable-payload-links"],
  ["unsupported filesystem", "portable-payload-entry"],
] as const;

function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function portableInstallRootIdentitySha256(path: string): string {
  return sha256Text(realpathSync(path));
}

// The real path of a root that may no longer exist: its nearest existing ancestor's real path with
// the missing tail appended.
function resolvedRootForRemoval(path: string): string {
  let cursor = resolve(path);
  const missing: string[] = [];
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missing.unshift(basename(cursor));
    cursor = parent;
  }
  const existing = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return join(existing, ...missing);
}

/**
 * The same identity for a root that may no longer exist. A root the managed-root policy admitted has
 * no symbolic link in its path, so this equals the identity recorded while it existed, as long as
 * the path is spelled the way it was recorded.
 */
export function portableInstallRootIdentityForRemoval(path: string): string {
  return sha256Text(resolvedRootForRemoval(path));
}

/**
 * The identity with letter case folded: Windows paths differ only in case across the places a root
 * is recorded (a Start-menu target, the default root), and a different spelling of the same folder
 * must not make a resume fail closed. Written to the uninstall journal while the root exists.
 */
export function portableInstallRootFoldedSha256(path: string): string {
  return sha256Text(resolvedRootForRemoval(path).toLowerCase());
}

// #KEIKO-0333: fail closed to `undefined` on a truncated / non-JSON registration file
// so a crash mid-write leaves callers with "no registration recorded" instead of a
// thrown SyntaxError. Matches launcher-state.ts loadState's behavior for the sibling
// state file: an unreadable state artifact is a signal, not a crash.
//
// PR-review follow-up: narrow the swallowed failure to JSON.parse's SyntaxError only.
// A filesystem error (EACCES, EMFILE, EIO) is NOT a "no registration" signal — the
// registration may still exist and be authoritative. Callers must see those failures
// so they do not skip managed-update / cleanup behaviour or overwrite retained
// installation attestation while the actual storage failure stays hidden.
export function readJson(path: string): unknown {
  return parseRegistrationJson(readFileSync(path, "utf8"));
}

function parseRegistrationJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Looked at without following: `existsSync` would follow a link to its target before refusing it.
function isLink(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
}

function assertRegistrationFileSafe(path: string): void {
  if (isLink(path)) throw new Error("portable install record refuses symlinked state file");
}

function assertStateDirSafe(stateDir: string): void {
  if (firstLinkOn(stateDir) !== undefined) {
    throw new Error("portable install record refuses symlinked state directory");
  }
}

function registrationFileExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// Looks at the registration's own entry only, so that a folder without one has nothing to refuse,
// also behind a link. A failed look answers true and leaves the refusal to the reader.
export function mayHoldPortableRegistration(stateDir: string): boolean {
  try {
    return registrationFileExists(join(stateDir, REGISTRATION_FILE));
  } catch {
    return true;
  }
}

export function hasPortableInstallRegistration(stateDir: string): boolean {
  assertStateDirSafe(stateDir);
  const path = join(stateDir, REGISTRATION_FILE);
  if (!registrationFileExists(path)) return false;
  assertRegistrationFileSafe(path);
  return true;
}

// #KEIKO-0333: write through mkdtemp -> write -> rename so a crash mid-write can never
// leave a truncated registration on disk. Reuses launcher-state.ts saveState's atomic
// idiom so the two state files that live side by side in the same `.keiko` directory
// have consistent durability semantics.
function writeRegistration(stateDir: string, registration: PortableInstallRegistration): void {
  assertStateDirSafe(stateDir);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, REGISTRATION_FILE);
  assertRegistrationFileSafe(path);
  const tmpDir = mkdtempSync(join(stateDir, ".portable-registration-"));
  // PR-review follow-up (KfQ thread 3770583048): mkdtempSync creates 0700 by default on
  // POSIX (glibc mkdtemp) but the guarantee is implementation-defined. Belt-and-suspenders:
  // explicitly chmod the staging directory to 0700 so a hostile umask (or a non-POSIX FS
  // that widened the default) cannot leave the temp readable to other users during the
  // brief writeFileSync → renameSync window.
  try {
    chmodSync(tmpDir, 0o700);
  } catch {
    // Best-effort on non-POSIX filesystems where chmod has no effect.
  }
  const tmpFile = join(tmpDir, "registration.json");
  try {
    // PR-review follow-up (Codex thread 3770922333): drop the ownership marker so
    // state-paths.ts's isMkdtempOwnedDir classifier can distinguish this Keiko staging dir
    // from a customer-created directory that happens to match the same prefix + 6-alphanum
    // shape. Without the marker, `keiko uninstall --state` walks past a look-alike rather
    // than recursively deleting user data.
    //
    // PR-review follow-up (Codex thread 3772030496): the marker write is now inside the
    // shared try/finally so its failure propagates and the rmSync in finally reclaims the
    // tmpDir immediately. Swallowing left a marker-less staging dir that a later
    // `uninstall --state` sweep would skip, matching launcher-state.ts saveState's
    // atomic-transaction contract. Mode 0o600 so the marker cannot leak the presence of
    // Keiko staging directories to other local users.
    writeFileSync(join(tmpDir, STAGING_OWNERSHIP_MARKER), "", { encoding: "utf8", mode: 0o600 });
    writeFileSync(tmpFile, `${JSON.stringify(registration, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    atomicPublishRename(tmpFile, path, {
      rename: renameSync,
      backoffMs: WINDOWS_ATOMIC_RENAME_BACKOFF_MS,
    });
  } finally {
    // PR-review follow-up (Codex thread 3771256638): rmSync failure MUST NOT masquerade as
    // a failed atomic rewrite. If renameSync succeeded, the registration is already
    // published; a cleanup failure on the marker-only tmpDir is a separate concern the
    // state-paths.ts sweep can address on a later run. Mirrors init.ts.
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort staging cleanup.
    }
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    // Best-effort on non-POSIX filesystems.
  }
}

function managedRegistration(input: {
  readonly layout: PortableLayout;
  readonly manifest: SetupManifest;
  readonly env: EnvSource;
  readonly home: string;
  readonly now: Date;
}): ManagedSetupRegistration {
  const realInstallRoot = realpathSync(input.layout.installRoot);
  const windowsGeneration =
    input.manifest.platformTarget === "windows-x64" && input.manifest.schemaVersion === 2
      ? input.manifest.windowsGeneration
      : undefined;
  if (windowsGeneration !== undefined && !input.manifest.stable) {
    throw new Error("portable Windows generation registration requires a stable package");
  }
  return {
    schemaVersion: windowsGeneration === undefined ? 1 : 2,
    status: "managed",
    updateEligible:
      input.manifest.platformTarget !== "windows-x64" || windowsGeneration !== undefined,
    platformTarget: input.manifest.platformTarget,
    packageVersion: input.manifest.packageVersion,
    stable: input.manifest.stable,
    managedRootLocator: managedRootLocator(
      input.manifest.platformTarget,
      realInstallRoot,
      input.env,
      input.home,
    ),
    setupManifestSha256: sha256File(input.layout.setupManifestPath),
    installRootIdentitySha256: sha256Text(realInstallRoot),
    launcherIdentitySha256: sha256File(input.layout.primaryLauncherPath),
    ...(windowsGeneration === undefined ? {} : { windowsGeneration }),
    updatedAt: input.now.toISOString(),
  };
}

function managedRootLocator(
  target: PortableTarget,
  installRoot: string,
  env: EnvSource,
  home: string,
): ManagedRootLocator {
  const defaultRoot = resolve(defaultManagedRoot(target, env, home));
  if (installRoot === defaultRoot) return { kind: "default" };
  const relativeToHome = relative(resolve(home), installRoot);
  if (
    relativeToHome.length > 0 &&
    relativeToHome !== ".." &&
    !relativeToHome.startsWith(`..${sep}`) &&
    !isAbsolute(relativeToHome)
  ) {
    // The record stores one separator on every host (#4068): a Windows host's relative() answers
    // with backslashes, and the locator would otherwise read differently from the one Linux wrote.
    return { kind: "home-relative", path: relativeToHome.split(sep).join("/") };
  }
  return { kind: "absolute-local", path: installRoot };
}

function setupFailureReasonCode(message: string): string {
  const match = SETUP_FAILURE_REASON_PATTERNS.find(([fragment]) => message.includes(fragment));
  return match?.[1] ?? "setup-failed";
}

function retainedInstallAttestation(registration: PortableInstallRegistration | undefined):
  | {
      readonly packageVersion: string;
      readonly stable: boolean;
      readonly installRootPlatformTarget: PortableTarget;
      readonly setupManifestSha256: string;
      readonly installRootIdentitySha256: string;
      readonly launcherIdentitySha256: string;
      readonly windowsGeneration?: WindowsGenerationBinding | undefined;
    }
  | undefined {
  if (registration === undefined) return undefined;
  const installRootPlatformTarget =
    registration.status === "managed"
      ? registration.platformTarget
      : registration.installRootPlatformTarget;
  if (
    installRootPlatformTarget === undefined ||
    registration.setupManifestSha256 === undefined ||
    registration.installRootIdentitySha256 === undefined ||
    registration.launcherIdentitySha256 === undefined
  ) {
    return undefined;
  }
  return {
    packageVersion: registration.packageVersion,
    stable: registration.stable,
    installRootPlatformTarget,
    setupManifestSha256: registration.setupManifestSha256,
    installRootIdentitySha256: registration.installRootIdentitySha256,
    launcherIdentitySha256: registration.launcherIdentitySha256,
    ...(registration.windowsGeneration === undefined
      ? {}
      : { windowsGeneration: registration.windowsGeneration }),
  };
}

export function writeManagedRegistration(input: {
  readonly stateDir: string;
  readonly layout: PortableLayout;
  readonly manifest: SetupManifest;
  readonly env: EnvSource;
  readonly home: string;
  readonly now: Date;
}): void {
  writeRegistration(input.stateDir, managedRegistration(input));
}

export function writeFailedRegistration(
  target: PortableTarget,
  stateDir: string,
  now: Date,
  failureReason: string,
): void {
  const existingRegistration = readPortableInstallRegistration(stateDir);
  const retainedAttestation = retainedInstallAttestation(existingRegistration);
  writeRegistration(stateDir, {
    schemaVersion: 1,
    status: "setup-failed",
    updateEligible: false,
    platformTarget: target,
    packageVersion: retainedAttestation?.packageVersion ?? "unknown",
    stable: retainedAttestation?.stable ?? false,
    failureReason: setupFailureReasonCode(failureReason),
    ...retainedAttestation,
    updatedAt: now.toISOString(),
  });
}

// The parser below refuses a network root silently; the refusal is logged here, without the path.
function namesNetworkRoot(raw: unknown): boolean {
  if (!isRecord(raw) || !isRecord(raw.managedRootLocator)) return false;
  const { path } = raw.managedRootLocator;
  return typeof path === "string" && isNetworkPath(path);
}

type PortableRegistrationRead = (
  | { readonly kind: "missing" | "damaged" }
  | { readonly kind: "readable"; readonly registration: PortableInstallRegistration }
) & { readonly refusedNetworkRoot: boolean };

/** Distinguishes absent state from damaged records in one bounded snapshot. */
export function readPortableRegistrationSnapshot(stateDir: string): PortableRegistrationRead {
  assertStateDirSafe(stateDir);
  const path = join(stateDir, REGISTRATION_FILE);
  assertRegistrationFileSafe(path);
  const text = readSmallStateFile(path);
  if (text === undefined) return { kind: "missing", refusedNetworkRoot: false };
  const raw = parseRegistrationJson(text);
  const refusedNetworkRoot = namesNetworkRoot(raw);
  if (isManagedRegistrationRecord(raw)) {
    return {
      kind: "readable",
      registration: managedRegistrationFromRecord(raw),
      refusedNetworkRoot,
    };
  }
  if (isFailedRegistrationRecord(raw)) {
    return {
      kind: "readable",
      registration: failedRegistrationFromRecord(raw),
      refusedNetworkRoot,
    };
  }
  return { kind: "damaged", refusedNetworkRoot };
}

export function readPortableInstallRegistration(
  stateDir: string,
  securityLogSink?: SecurityLogSink,
): PortableInstallRegistration | undefined {
  const snapshot = readPortableRegistrationSnapshot(stateDir);
  if (snapshot.refusedNetworkRoot)
    emitStatePathRefusal(securityLogSink, "portable-registration", 1);
  return snapshot.kind === "readable" ? snapshot.registration : undefined;
}

// PR-review follow-up (Codex threads 3771011311 + 3771684322 + 3771815001): destructive
// callers such as `keiko uninstall --state` and `keiko portable setup` must refuse when the
// registration file EXISTS but is not a recognized-schema record. Two failure modes:
//
//   1. Unparseable bytes (truncated / non-JSON): would be treated as absent and either
//      deleted (uninstall) or overwritten with a new setup-failed record (setup).
//   2. Parseable JSON that does not match any known schema (future Keiko schema, hand-edited
//      record, corrupted fields): `readPortableInstallRegistration` returns undefined for
//      the same reason — so `portable setup` would still overwrite via
//      recordPreLockSetupFailure and `uninstall --state` would still delete the file as
//      generic owned state, losing the locator and attestation the operator needs to recover
//      the pre-existing installation.
//
// Both cases fail closed with the same operator remediation: repair or remove the file
// before retrying. The adoption gate downstream ("existing same-path managed install root is
// not attested") only fires when a managed root is discoverable, which schema-invalid
// records may not carry — so this guard is the load-bearing check for that class.
//
// A refusal ends the caller's run before anything else reads the record, so a network root in it
// leaves its line here.
export function isPortableInstallRegistrationCorrupt(
  stateDir: string,
  securityLogSink?: SecurityLogSink,
): boolean {
  const snapshot = readPortableRegistrationSnapshot(stateDir);
  if (snapshot.kind !== "damaged") return false;
  if (snapshot.refusedNetworkRoot)
    emitStatePathRefusal(securityLogSink, "portable-registration", 1);
  return true;
}

export function readManagedRegistration(stateDir: string): ManagedSetupRegistration | undefined {
  const registration = readPortableInstallRegistration(stateDir);
  return registration?.status === "managed" ? registration : undefined;
}

function isManagedRegistrationRecord(value: unknown): value is Record<string, unknown> {
  if (!hasManagedRegistrationBase(value)) return false;
  if (value.schemaVersion === 2) return isWindowsManagedRegistrationV2(value);
  return value.platformTarget === "windows-x64" || value.updateEligible === true;
}

function hasManagedRegistrationBase(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || (value.schemaVersion !== 1 && value.schemaVersion !== 2)) return false;
  if (value.status !== "managed" || typeof value.updateEligible !== "boolean") return false;
  if (
    !isPortableTarget(typeof value.platformTarget === "string" ? value.platformTarget : undefined)
  ) {
    return false;
  }
  if (typeof value.packageVersion !== "string" || typeof value.stable !== "boolean") return false;
  return true;
}

function isWindowsManagedRegistrationV2(value: Record<string, unknown>): boolean {
  if (!isEligibleWindowsRegistrationV2(value)) return false;
  if (!hasExactKeys(value, WINDOWS_REGISTRATION_V2_KEYS)) return false;
  try {
    const generation = parseWindowsGenerationBinding(value.windowsGeneration);
    return (
      hasStrictWindowsRegistrationIdentity(value) &&
      isCanonicalIsoTimestamp(value.updatedAt) &&
      generation.launcherSha256 === value.launcherIdentitySha256
    );
  } catch {
    return false;
  }
}

function isEligibleWindowsRegistrationV2(value: Record<string, unknown>): boolean {
  return (
    value.platformTarget === "windows-x64" &&
    value.updateEligible === true &&
    value.stable === true &&
    typeof value.packageVersion === "string" &&
    STABLE_SEMVER_RE.test(value.packageVersion)
  );
}

function hasStrictWindowsRegistrationIdentity(value: Record<string, unknown>): boolean {
  return (
    isStrictManagedRootLocator(value.managedRootLocator) &&
    parseSha256(value.setupManifestSha256) !== undefined &&
    parseSha256(value.installRootIdentitySha256) !== undefined &&
    parseSha256(value.launcherIdentitySha256) !== undefined
  );
}

function isCanonicalIsoTimestamp(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function managedRegistrationFromRecord(raw: Record<string, unknown>): ManagedSetupRegistration {
  const platformTarget =
    typeof raw.platformTarget === "string" && isPortableTarget(raw.platformTarget)
      ? raw.platformTarget
      : undefined;
  if (platformTarget === undefined) {
    throw new Error("portable registration target is invalid");
  }
  return {
    schemaVersion: raw.schemaVersion === 2 ? 2 : 1,
    status: "managed",
    updateEligible:
      raw.schemaVersion === 1 && platformTarget === "windows-x64"
        ? false
        : raw.updateEligible === true,
    platformTarget,
    packageVersion: String(raw.packageVersion),
    stable: raw.stable === true,
    managedRootLocator: parseManagedRootLocator(raw.managedRootLocator),
    setupManifestSha256: parseSha256(raw.setupManifestSha256),
    installRootIdentitySha256: parseSha256(raw.installRootIdentitySha256),
    launcherIdentitySha256: parseSha256(raw.launcherIdentitySha256),
    ...(raw.schemaVersion === 2
      ? { windowsGeneration: parseWindowsGenerationBinding(raw.windowsGeneration) }
      : {}),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
  };
}

function hasExactKeys(record: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(record).sort((left, right) => left.localeCompare(right, "en-US"));
  return (
    actual.length === expected.length &&
    [...expected]
      .sort((left, right) => left.localeCompare(right, "en-US"))
      .every((key, i) => actual[i] === key)
  );
}

function parseSha256(value: unknown): string | undefined {
  return typeof value === "string" && SHA256_RE.test(value) ? value : undefined;
}

function parseManagedRootLocator(value: unknown): ManagedRootLocator | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || typeof value.kind !== "string") return undefined;
  if (value.kind === "default") return { kind: "default" };
  const path = parseManagedRootLocatorPath(value.path);
  if (path === undefined) return undefined;
  if (value.kind === "home-relative" && isSafeHomeRelativeLocatorPath(path)) {
    return { kind: "home-relative", path };
  }
  if (value.kind === "absolute-local" && isSafeAbsoluteLocalLocatorPath(path)) {
    return { kind: "absolute-local", path };
  }
  return undefined;
}

function isStrictManagedRootLocator(value: unknown): boolean {
  const locator = parseManagedRootLocator(value);
  if (locator === undefined || !isRecord(value)) return false;
  return hasExactKeys(value, locator.kind === "default" ? ["kind"] : ["kind", "path"]);
}

function parseManagedRootLocatorPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.length === 0 || value.length > 1024) return undefined;
  return value;
}

function isSafeHomeRelativeLocatorPath(value: string): boolean {
  // `C:name` is relative to the current folder of drive C, not to the home folder.
  if (isSafeAbsoluteLocalLocatorPath(value) || /^[A-Za-z]:/u.test(value)) return false;
  return value
    .split(/[\\/]+/)
    .every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function isSafeAbsoluteLocalLocatorPath(value: string): boolean {
  return !isNetworkPath(value) && (isAbsolute(value) || WINDOWS_DRIVE_ABSOLUTE_PATH.test(value));
}

function isFailedRegistrationRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || value.schemaVersion !== 1) return false;
  if (value.status !== "setup-failed" || value.updateEligible !== false) return false;
  if (
    !isPortableTarget(typeof value.platformTarget === "string" ? value.platformTarget : undefined)
  ) {
    return false;
  }
  if (typeof value.packageVersion !== "string" || typeof value.stable !== "boolean") return false;
  return hasValidOptionalWindowsGeneration(value.windowsGeneration);
}

function hasValidOptionalWindowsGeneration(value: unknown): boolean {
  if (value === undefined) return true;
  try {
    parseWindowsGenerationBinding(value);
    return true;
  } catch {
    return false;
  }
}

function failedRegistrationFromRecord(raw: Record<string, unknown>): FailedSetupRegistration {
  const platformTarget =
    typeof raw.platformTarget === "string" && isPortableTarget(raw.platformTarget)
      ? raw.platformTarget
      : undefined;
  if (platformTarget === undefined) {
    throw new Error("portable registration target is invalid");
  }
  return {
    schemaVersion: 1,
    status: "setup-failed",
    updateEligible: false,
    platformTarget,
    packageVersion: String(raw.packageVersion),
    stable: raw.stable === true,
    failureReason: typeof raw.failureReason === "string" ? raw.failureReason : undefined,
    installRootPlatformTarget:
      typeof raw.installRootPlatformTarget === "string" &&
      isPortableTarget(raw.installRootPlatformTarget)
        ? raw.installRootPlatformTarget
        : undefined,
    setupManifestSha256: parseSha256(raw.setupManifestSha256),
    installRootIdentitySha256: parseSha256(raw.installRootIdentitySha256),
    launcherIdentitySha256: parseSha256(raw.launcherIdentitySha256),
    ...(raw.windowsGeneration === undefined
      ? {}
      : { windowsGeneration: parseWindowsGenerationBinding(raw.windowsGeneration) }),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
  };
}

export function registrationMatches(
  registration: ManagedSetupRegistration,
  layout: PortableLayout,
  manifest: SetupManifest,
): boolean {
  return (
    registrationIdentityMatches(registration, layout, manifest) &&
    registrationGenerationMatches(registration, layout, manifest)
  );
}

/**
 * Whether a registration still describes a partly removed installation: the same checks as
 * `registrationMatches` for the setup manifest, the root identity and the Windows generation, but a
 * launcher that a first removal run already deleted is not a mismatch (a present one must match).
 */
export function registrationResumeMatches(
  registration: ManagedSetupRegistration,
  layout: PortableLayout,
  manifest: SetupManifest,
): boolean {
  const launcherMatches =
    !existsSync(layout.primaryLauncherPath) ||
    registration.launcherIdentitySha256 === sha256File(layout.primaryLauncherPath);
  return (
    registration.platformTarget === manifest.platformTarget &&
    registration.packageVersion === manifest.packageVersion &&
    registration.stable === manifest.stable &&
    registration.setupManifestSha256 === sha256File(layout.setupManifestPath) &&
    registration.installRootIdentitySha256 ===
      portableInstallRootIdentitySha256(layout.installRoot) &&
    launcherMatches &&
    registrationGenerationMatches(registration, layout, manifest)
  );
}

function registrationIdentityMatches(
  registration: ManagedSetupRegistration,
  layout: PortableLayout,
  manifest: SetupManifest,
): boolean {
  return (
    registration.platformTarget === manifest.platformTarget &&
    registration.packageVersion === manifest.packageVersion &&
    registration.stable === manifest.stable &&
    registration.setupManifestSha256 === sha256File(layout.setupManifestPath) &&
    registration.installRootIdentitySha256 ===
      portableInstallRootIdentitySha256(layout.installRoot) &&
    registration.launcherIdentitySha256 === sha256File(layout.primaryLauncherPath)
  );
}

function registrationGenerationMatches(
  registration: ManagedSetupRegistration,
  layout: PortableLayout,
  manifest: SetupManifest,
): boolean {
  if (manifest.platformTarget !== "windows-x64" || manifest.schemaVersion === 1) {
    return registration.windowsGeneration === undefined;
  }
  const generation = registration.windowsGeneration;
  if (registration.schemaVersion !== 2 || generation === undefined) return false;
  return (
    resolve(layout.resourceRoot) ===
      resolve(layout.installRoot, ...manifest.windowsGeneration.resourceRoot.split("/")) &&
    windowsGenerationBindingsMatch(generation, manifest.windowsGeneration)
  );
}

function windowsGenerationBindingsMatch(
  left: WindowsGenerationBinding,
  right: WindowsGenerationBinding,
): boolean {
  return WINDOWS_GENERATION_KEYS.every((key) => left[key] === right[key]);
}
