// The install inventory behind `keiko doctor` (#3618): which Keiko runs, and which other Keiko
// installs this computer has in the few places Keiko can know about without searching.
//
// Read-only and bounded. The producers in install-inventory-sources.ts and
// install-inventory-path.ts read only fixed files at fixed places: the running entry, the current
// project, the folders on PATH, and the portable registration and launcher records in the runtime
// state folder. Nothing here walks a disk, searches a home folder or writes a file; the one deeper
// read is the attestation of a registered portable root (see install-inventory-sources.ts).
//
// "current" means the newest comparable version found on this computer. Doctor does not look
// up releases in the registry. A readable, usable install is stale when its product version is
// older than the newest comparable one. A stable release is compared with other releases.

import { arch, homedir } from "node:os";
import {
  compareProductVersions,
  isProductVersion,
  isStableProductVersion,
  KEIKO_PRODUCT_VERSION,
} from "@oscharko-dev/keiko-contracts/runtime/version";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import {
  createInstallReadFailureLog,
  type InstallReadFailure,
  type InstallReadFailureLog,
} from "./install-inventory-failures.js";
import { collectPathCandidates } from "./install-inventory-path.js";
import {
  collectLauncherCandidates,
  collectPortableCandidates,
  collectProjectCandidates,
  collectRunningCandidate,
} from "./install-inventory-sources.js";
import {
  installEntryLabel,
  installRecommendation,
  profileRegistrationRecommendation,
} from "./install-inventory-text.js";

export const INSTALL_INVENTORY_SCHEMA_VERSION = 1 as const;

export const INSTALL_INVENTORY_KINDS = [
  "running-entry",
  "project-build",
  "project-package",
  "path-shim",
  "portable-registration",
  "launcher-record",
] as const;
export type InstallInventoryKind = (typeof INSTALL_INVENTORY_KINDS)[number];

export const INSTALL_INVENTORY_STATUSES = [
  "current",
  "stale",
  "unsupported",
  "ambiguous",
  "repair-required",
] as const;
export type InstallInventoryStatus = (typeof INSTALL_INVENTORY_STATUSES)[number];

// Every reason code belongs to exactly one status. The table is the one source for both.
export const INSTALL_INVENTORY_REASON_STATUS = {
  "newest-found": "current",
  "older-than-newest": "stale",
  "version-unreadable": "ambiguous",
  "layout-unrecognized": "ambiguous",
  "portable-attestation-unavailable": "ambiguous",
  "portable-registration-unreadable": "ambiguous",
  "launcher-state-unreadable": "ambiguous",
  "package-name-mismatch": "unsupported",
  "node-engine-mismatch": "unsupported",
  "platform-mismatch": "unsupported",
  "package-json-damaged": "repair-required",
  "install-incomplete": "repair-required",
  "portable-registration-damaged": "repair-required",
  "portable-setup-failed": "repair-required",
  "portable-root-unattested": "repair-required",
  "launcher-state-damaged": "repair-required",
  "launcher-target-missing": "repair-required",
  "launcher-target-modified": "repair-required",
} as const satisfies Readonly<Record<string, InstallInventoryStatus>>;
export type InstallInventoryReason = keyof typeof INSTALL_INVENTORY_REASON_STATUS;
export const INSTALL_INVENTORY_REASONS = Object.keys(
  INSTALL_INVENTORY_REASON_STATUS,
) as readonly InstallInventoryReason[];

// A finding fixes the status before any version comparison: damage, a clear mismatch, or an
// install whose version cannot be compared.
export type InstallFindingReason = Exclude<
  InstallInventoryReason,
  "newest-found" | "older-than-newest"
>;

export const INSTALL_INVENTORY_SKIP_SOURCES = [
  "running-entry",
  "path",
  "portable-registration",
  "launcher-records",
] as const;
export type InstallInventorySkipSource = (typeof INSTALL_INVENTORY_SKIP_SOURCES)[number];

export const INSTALL_INVENTORY_SKIP_REASONS = [
  "running-entry-unavailable",
  "state-dir-absent",
  "path-unset",
  "path-entry-missing",
  "path-entry-relative",
  "path-entry-unexpanded",
  "path-entries-truncated",
  "launcher-records-truncated",
] as const;
export type InstallInventorySkipReason = (typeof INSTALL_INVENTORY_SKIP_REASONS)[number];

export type PathRole = "winner" | "shadowed";

export interface InstallInventoryEntry {
  readonly kind: InstallInventoryKind;
  // Every source that found this install, the entry's own kind first.
  readonly sources: readonly InstallInventoryKind[];
  // What the install is, for people, including its PATH role (install-inventory-text.ts).
  readonly label: string;
  readonly version: string | undefined;
  // A different, readable version at the running entry's own install location.
  readonly installedVersion?: string;
  // Absolute location. Only the terminal shows it, with the home folder shortened to `~`.
  readonly location: string | undefined;
  readonly status: InstallInventoryStatus;
  readonly reason: InstallInventoryReason;
  // The next step in one plain sentence; undefined when there is nothing to do.
  readonly recommendation: string | undefined;
  readonly pathRole: PathRole | undefined;
}

export interface InstallInventorySkip {
  readonly source: InstallInventorySkipSource;
  readonly reason: InstallInventorySkipReason;
  readonly location: string | undefined;
  readonly count?: number;
}

export interface InstallInventory {
  readonly schemaVersion: typeof INSTALL_INVENTORY_SCHEMA_VERSION;
  readonly newestVersion: string | undefined;
  // The newest release (no prerelease part) found; what a release is compared with.
  readonly newestReleaseVersion: string | undefined;
  readonly entries: readonly InstallInventoryEntry[];
  readonly skipped: readonly InstallInventorySkip[];
  // Reads that failed; the entries and skips above already say what that means.
  readonly readFailures: readonly InstallReadFailure[];
}

// What a producer reports before the inventory compares versions.
export interface InstallCandidate {
  readonly kind: InstallInventoryKind;
  readonly version: string | undefined;
  readonly location: string | undefined;
  // The canonical package root (case-folded where the filesystem folds case); two candidates with
  // the same identity are one install found twice.
  readonly identity: string | undefined;
  readonly finding: InstallFindingReason | undefined;
  readonly pathRole?: PathRole | undefined;
  readonly pathWinnerUncertain?: boolean | undefined;
  // How the install was made when its advice differs from a global npm package: project package,
  // portable root, or an npm package whose installation type could not be established.
  readonly installedAs?: InstalledAs | undefined;
  readonly repairUsesProfileState?: true;
}

// A `keiko` on PATH from a project's `node_modules/.bin` is updated in that project; a portable root
// has no npm folder and is updated or restored with the portable package.
export type InstalledAs = "project-bin" | "portable-root" | "unknown-package";

export interface InstallSourceResult {
  readonly candidates: readonly InstallCandidate[];
  readonly skipped: readonly InstallInventorySkip[];
}

export interface InstallInventoryContext {
  readonly cwd: string;
  readonly env: EnvSource;
  readonly argv: readonly string[];
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly home: string;
  readonly nodeVersion: string;
  readonly runningVersion: string;
}

// One collection: the context plus the log every caught read failure is recorded in.
export interface InstallInventoryScope extends InstallInventoryContext {
  readonly readFailureLog: InstallReadFailureLog;
}

export function defaultInstallInventoryContext(
  overrides: Partial<InstallInventoryContext> = {},
): InstallInventoryContext {
  return {
    cwd: overrides.cwd ?? process.cwd(),
    env: overrides.env ?? process.env,
    argv: overrides.argv ?? process.argv,
    platform: overrides.platform ?? process.platform,
    arch: overrides.arch ?? arch(),
    home: overrides.home ?? homedir(),
    nodeVersion: overrides.nodeVersion ?? process.version,
    runningVersion: overrides.runningVersion ?? KEIKO_PRODUCT_VERSION,
  };
}

// Whether the later source's place is the one the next step speaks of: a portable root, or the npm
// prefix of a global command that is also the running Keiko.
function namesInstall(first: InstallCandidate, next: InstallCandidate): boolean {
  if (first.installedAs === undefined && next.installedAs === "portable-root") return true;
  return first.kind === "running-entry" && next.kind === "path-shim";
}

function mergeCandidates(
  first: InstallCandidate,
  sources: InstallInventoryKind[],
  next: InstallCandidate,
): InstallCandidate {
  // Only the first folder on PATH names the global command; a later, shadowed one does not.
  const takesLocation = !sources.includes(next.kind) && namesInstall(first, next);
  if (!sources.includes(next.kind)) sources.push(next.kind);
  return {
    ...first,
    location: takesLocation ? (next.location ?? first.location) : first.location,
    version: first.version ?? next.version,
    finding: first.finding ?? next.finding,
    pathRole: first.pathRole ?? next.pathRole,
    pathWinnerUncertain: first.pathWinnerUncertain ?? next.pathWinnerUncertain,
    // How the install was made decides its next step, whichever source saw it first.
    installedAs: first.installedAs ?? next.installedAs,
  };
}

interface MergedCandidate {
  candidate: InstallCandidate;
  readonly sources: InstallInventoryKind[];
  readonly runningVersion: string | undefined;
  installedVersion: string | undefined;
}

// One install found through several sources (the running entry that is also the PATH winner, a
// project package reached through `node_modules/.bin`) is shown once, under its first source.
export function mergeByIdentity(
  candidates: readonly InstallCandidate[],
): readonly MergedCandidate[] {
  const merged: MergedCandidate[] = [];
  for (const candidate of candidates) {
    const existing =
      candidate.identity === undefined
        ? undefined
        : merged.find((item) => item.candidate.identity === candidate.identity);
    if (existing === undefined) {
      merged.push({
        candidate,
        sources: [candidate.kind],
        runningVersion:
          candidate.kind === "running-entry" ? comparableVersion(candidate) : undefined,
        installedVersion: undefined,
      });
      continue;
    }
    if (existing.runningVersion !== undefined && candidate.kind !== "running-entry") {
      // The producers run in order, so the latest usable disk read takes precedence.
      existing.installedVersion = comparableVersion(candidate) ?? existing.installedVersion;
    }
    existing.candidate = mergeCandidates(existing.candidate, existing.sources, candidate);
  }
  return merged;
}

function comparableVersion(candidate: InstallCandidate): string | undefined {
  if (candidate.finding !== undefined) return undefined;
  return candidate.version !== undefined && isProductVersion(candidate.version)
    ? candidate.version
    : undefined;
}

export interface NewestVersions {
  // The newest readable version among installs without a finding.
  readonly newest: string | undefined;
  // The newest of those that is a release, without a prerelease part.
  readonly newestRelease: string | undefined;
}

function newer(current: string | undefined, version: string): string {
  return current === undefined || compareProductVersions(version, current) > 0 ? version : current;
}

// A damaged or mismatched install never makes a healthy one stale.
export function newestComparableVersions(
  candidates: readonly InstallCandidate[],
  installedVersions: readonly (string | undefined)[] = [],
): NewestVersions {
  let newest: string | undefined;
  let newestRelease: string | undefined;
  for (const version of [...candidates.map(comparableVersion), ...installedVersions]) {
    if (version === undefined) continue;
    newest = newer(newest, version);
    if (isStableProductVersion(version)) newestRelease = newer(newestRelease, version);
  }
  return { newest, newestRelease };
}

/** What `version` is compared with: a release with the newest release, a prerelease with all. */
export function referenceVersionFor(version: string, newest: NewestVersions): string | undefined {
  return isStableProductVersion(version) ? newest.newestRelease : newest.newest;
}

export function reasonFor(
  candidate: InstallCandidate,
  newest: NewestVersions,
): InstallInventoryReason {
  if (candidate.finding !== undefined) return candidate.finding;
  const version = comparableVersion(candidate);
  const reference = version === undefined ? undefined : referenceVersionFor(version, newest);
  if (version === undefined || reference === undefined) return "version-unreadable";
  return compareProductVersions(version, reference) < 0 ? "older-than-newest" : "newest-found";
}

// A running Keiko that another source also found takes that source's next step: the other source
// knows how the install was made (a global npm prefix, a project), the running entry does not.
function adviceKind(
  kind: InstallInventoryKind,
  sources: readonly InstallInventoryKind[],
): InstallInventoryKind {
  if (kind !== "running-entry") return kind;
  return sources.find((source) => source !== "running-entry") ?? kind;
}

export function entryFor(
  candidate: InstallCandidate,
  newest: NewestVersions,
  sources: readonly InstallInventoryKind[] = [candidate.kind],
  installedVersion?: string,
): InstallInventoryEntry {
  const reason = reasonFor(candidate, newest);
  const advice = adviceKind(candidate.kind, sources);
  const reference =
    candidate.version === undefined ? undefined : referenceVersionFor(candidate.version, newest);
  const repairAdvice = candidate.repairUsesProfileState
    ? profileRegistrationRecommendation(reason)
    : undefined;
  const runningVersion = comparableVersion(candidate);
  const newerAtThisLocation =
    installedVersion !== undefined &&
    runningVersion !== undefined &&
    compareProductVersions(installedVersion, runningVersion) > 0;
  return {
    kind: candidate.kind,
    sources,
    label: installEntryLabel(
      candidate.kind,
      candidate.pathRole,
      candidate.installedAs,
      candidate.pathWinnerUncertain,
    ),
    version: candidate.version,
    ...(installedVersion === undefined ? {} : { installedVersion }),
    location: candidate.location,
    status: INSTALL_INVENTORY_REASON_STATUS[reason],
    reason,
    recommendation: newerAtThisLocation
      ? "Restart Keiko from this location to use the installed version."
      : (repairAdvice ?? installRecommendation(advice, reason, candidate.installedAs, reference)),
    pathRole: candidate.pathRole,
  };
}

export function inventoryFrom(
  results: readonly InstallSourceResult[],
  readFailures: readonly InstallReadFailure[] = [],
): InstallInventory {
  const merged = mergeByIdentity(results.flatMap((result) => result.candidates)).map((item) => ({
    ...item,
    installedVersion:
      item.candidate.finding === undefined && item.installedVersion !== item.runningVersion
        ? item.installedVersion
        : undefined,
  }));
  const newest = newestComparableVersions(
    merged.map(({ candidate }) => candidate),
    merged.map(({ installedVersion }) => installedVersion),
  );
  const entries = merged.map(({ candidate, sources, installedVersion }) =>
    entryFor(candidate, newest, sources, installedVersion),
  );
  return {
    schemaVersion: INSTALL_INVENTORY_SCHEMA_VERSION,
    newestVersion: newest.newest,
    newestReleaseVersion: newest.newestRelease,
    entries,
    skipped: results.flatMap((result) => result.skipped),
    readFailures,
  };
}

export function collectInstallInventory(context: InstallInventoryContext): InstallInventory {
  const scope: InstallInventoryScope = {
    ...context,
    readFailureLog: createInstallReadFailureLog(),
  };
  const results = [
    collectRunningCandidate(scope),
    collectProjectCandidates(scope),
    collectPathCandidates(scope),
    collectPortableCandidates(scope),
    collectLauncherCandidates(scope),
  ];
  return inventoryFrom(results, scope.readFailureLog.failures());
}
