import { SDK_VERSION } from "@oscharko-dev/keiko-sdk";
import type {
  ReleaseImpactCatalog,
  UpdateInstallMode,
  UpdatePreflightBlockerCode,
  UpdatePreflightPortableInstallability,
  UpdatePreflightReport,
  UpdatePortableTarget,
} from "@oscharko-dev/keiko-contracts";
import { UPDATE_PORTABLE_TARGET_ASSET_NAMES } from "@oscharko-dev/keiko-contracts/runtime/update-session";
import type { UiHandlerDeps } from "./deps.js";
import type { RouteContext, RouteResult } from "./routes.js";
import {
  recordRegistryCheck,
  recordReleaseNotesProjection,
  recordUpdateInstallMode,
} from "./update-preflight-activity.js";
import { detectUpdateInstallMode, productionUpdateFacts } from "./update-install-mode.js";
import { fetchPortableGitHubReleaseAssets } from "./update-preflight-portable-assets.js";
import {
  compareSemver,
  fallbackReleaseFromImpact,
  fetchGitHubRelease,
  registryRouteFlags,
  fetchRegistryLatestVersion,
  type RegistryOutcome,
} from "./update-preflight-registry.js";
import { readBundledCatalogFromDisk, validateBundledCatalog } from "./update-preflight-catalog.js";
import {
  blocker,
  impactFromCatalog,
  packageReviewBlocked,
  type CatalogImpactResolution,
} from "./update-preflight-impact.js";
import type { PackageImpactSource } from "./update-package-updates.js";
import {
  currentVersionReport,
  degradedRegistryReport,
  externallyManagedReport,
  portableCurrentVersionReport,
  portableInstallModeBlockedReport,
  portableReleaseUnavailableReport,
  portableUpdateAvailableReport,
  reportBase,
  updateAvailableReportFromOutcomes,
} from "./update-preflight-report.js";
import type { UpdateCandidateAuthority } from "./update-candidate-authority.js";

interface UpdatePreflightRuntimeOptions {
  readonly currentVersion?: string | (() => string);
  readonly bundledCatalog?: ReleaseImpactCatalog | undefined;
  readonly clock?: (() => Date) | undefined;
  readonly installMode?: (() => UpdateInstallMode) | undefined;
  readonly candidateAuthority?: UpdateCandidateAuthority | undefined;
  /** Reads what a newer npm version changes from that version's own package (ADR-0099, npm updates). */
  readonly packageImpact?: PackageImpactSource | undefined;
}

/** A passive read never downloads: it only reports what a check the person asked for has learned. */
type PreflightReading = "passive" | "asked";

export interface UpdatePreflightService {
  getStartupReport(deps: UiHandlerDeps, correlationId?: string): Promise<UpdatePreflightReport>;
  runManualCheck(deps: UiHandlerDeps, correlationId?: string): Promise<UpdatePreflightReport>;
  runValidationCheck?(deps: UiHandlerDeps): Promise<UpdatePreflightReport>;
}

interface PreflightRun {
  readonly deps: UiHandlerDeps;
  readonly options: UpdatePreflightRuntimeOptions;
  readonly mode: UpdateInstallMode;
  readonly reading: PreflightReading;
  readonly correlationId: string | undefined;
}

/**
 * What the target version changes. The catalog inside the running package only knows the versions
 * up to its own, so for a newer one the reviewed catalog of that version itself is read. Without
 * this step every npm installation refused every update as "release-impact-missing".
 */
async function packageImpactResolution(
  run: PreflightRun,
  currentVersion: string,
  targetVersion: string,
): Promise<CatalogImpactResolution> {
  const { deps, options, mode, reading, correlationId } = run;
  const bundled = impactFromCatalog(
    validateBundledCatalog(options.bundledCatalog) ?? readBundledCatalogFromDisk(deps.diagnostics),
    currentVersion,
    targetVersion,
  );
  if (bundled.targetReviewed || options.packageImpact === undefined) return bundled;
  const review =
    reading === "asked"
      ? await options.packageImpact.review(mode, targetVersion, correlationId)
      : options.packageImpact.known(mode, targetVersion);
  if (review === undefined) return bundled;
  if (review === "not-loaded") return packageReviewBlocked("release-impact-not-loaded");
  return review.status === "reviewed"
    ? impactFromCatalog(review.catalog, currentVersion, targetVersion)
    : packageReviewBlocked(review.code);
}

async function updateAvailableReport(
  run: PreflightRun,
  base: ReturnType<typeof reportBase>,
  currentVersion: string,
  targetVersion: string,
  registry: Awaited<ReturnType<typeof fetchRegistryLatestVersion>>,
): Promise<UpdatePreflightReport> {
  const { deps, correlationId } = run;
  const impactResolution = await packageImpactResolution(run, currentVersion, targetVersion);
  const blockers = [...impactResolution.blockers];
  if (registry.manualUpdateReason !== undefined) {
    blockers.push(blocker("one-click-ineligible", registry.manualUpdateReason, "normal", true));
  }
  const github = await fetchGitHubRelease(deps, targetVersion, correlationId);
  const fallbackRelease = fallbackReleaseFromImpact(targetVersion, impactResolution.impact);
  return updateAvailableReportFromOutcomes(base, targetVersion, registry, github, fallbackRelease, {
    ...impactResolution,
    blockers,
  });
}

function processEnvFrom(deps: UiHandlerDeps): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(deps.env)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function installModeForPreflight(
  deps: UiHandlerDeps,
  options: UpdatePreflightRuntimeOptions,
): UpdateInstallMode {
  if (options.installMode !== undefined) return options.installMode();
  const env = processEnvFrom(deps);
  // An availability read: a pass an earlier passive read saw may be reused.
  return detectUpdateInstallMode(
    productionUpdateFacts(env),
    env,
    undefined,
    undefined,
    "passive-read",
  );
}

function isPortableInstallMode(mode: UpdateInstallMode): boolean {
  return mode.installKind?.startsWith("portable-") === true || mode.portable !== undefined;
}

function portableInstallability(
  target: UpdatePortableTarget,
  status: UpdatePreflightPortableInstallability["status"],
): UpdatePreflightPortableInstallability {
  return {
    source: "github-release-asset",
    target,
    requiredAssetName: UPDATE_PORTABLE_TARGET_ASSET_NAMES[target],
    status,
  };
}

async function portablePreflightReport(
  deps: UiHandlerDeps,
  base: ReturnType<typeof reportBase>,
  currentVersion: string,
  target: UpdatePortableTarget,
  options: UpdatePreflightRuntimeOptions,
  correlationId: string | undefined,
): Promise<UpdatePreflightReport> {
  const outcome = await fetchPortableGitHubReleaseAssets(
    deps,
    currentVersion,
    target,
    correlationId,
  );
  if (outcome.status !== "live") {
    return portableReleaseUnavailableReport(
      base,
      portableInstallability(target, outcome.status === "malformed" ? "malformed" : "unavailable"),
      outcome.status,
      outcome.blockers,
      [outcome.warning],
      outcome.failureDetails,
    );
  }
  if (compareSemver(outcome.targetVersion, currentVersion) <= 0) {
    return portableCurrentVersionReport(
      base,
      outcome.targetVersion,
      outcome.release,
      outcome.portableAsset,
      outcome.warnings,
    );
  }
  const catalog =
    validateBundledCatalog(options.bundledCatalog) ?? readBundledCatalogFromDisk(deps.diagnostics);
  const impactResolution = impactFromCatalog(
    outcome.releaseImpactCatalog ?? catalog,
    currentVersion,
    outcome.targetVersion,
  );
  return portableUpdateAvailableReport(
    base,
    outcome.targetVersion,
    outcome.release,
    outcome.portableAsset,
    impactResolution,
    outcome.blockers,
    outcome.warnings,
  );
}

// The blocker code is what the update window reads without a session: a volume refusal must not
// read as "set this install up first".
function portableBlockerCode(reason: UpdateInstallMode["reason"]): UpdatePreflightBlockerCode {
  if (reason === "portable-update-unavailable" || reason === "portable-target-unpublished") {
    return "portable-update-unavailable";
  }
  if (reason === "portable-it-managed") return "portable-install-managed-externally";
  if (reason === "portable-volume-not-local") return "portable-install-volume-not-local";
  if (reason === "portable-volume-unverified") return "portable-install-volume-unverified";
  return "portable-install-mode-ineligible";
}

function portableBlockedReport(
  base: ReturnType<typeof reportBase>,
  mode: UpdateInstallMode,
): UpdatePreflightReport {
  const message =
    mode.manualInstructions ?? "This portable install is not eligible for in-app self-update.";
  // Managed outside the app without a portable payload: there is no release asset to name.
  if (mode.portable === undefined && mode.reason === "portable-it-managed") {
    return externallyManagedReport(base, message);
  }
  const target = mode.portable?.target ?? "windows-x64";
  const code = portableBlockerCode(mode.reason);
  return portableInstallModeBlockedReport(
    base,
    portableInstallability(target, "install-mode-ineligible"),
    message,
    code,
  );
}

async function portableModePreflightReport(
  deps: UiHandlerDeps,
  base: ReturnType<typeof reportBase>,
  currentVersion: string,
  mode: UpdateInstallMode,
  options: UpdatePreflightRuntimeOptions,
  correlationId: string | undefined,
): Promise<UpdatePreflightReport | undefined> {
  if (mode.status === "supported" && mode.installKind === "portable-managed") {
    const target = mode.portable?.target;
    if (target !== undefined) {
      return portablePreflightReport(deps, base, currentVersion, target, options, correlationId);
    }
  }
  return isPortableInstallMode(mode) ? portableBlockedReport(base, mode) : undefined;
}

async function checkedRegistry(
  deps: UiHandlerDeps,
  currentVersion: string,
  correlationId: string | undefined,
): Promise<RegistryOutcome> {
  const startedAt = performance.now();
  const registry = await fetchRegistryLatestVersion(deps, currentVersion, correlationId);
  const updateAvailable =
    registry.latestVersion !== undefined &&
    compareSemver(registry.latestVersion, currentVersion) > 0;
  recordRegistryCheck(
    deps.activityLog,
    { ...registry, ...registryRouteFlags(deps) },
    updateAvailable,
    Math.round(performance.now() - startedAt),
    correlationId,
  );
  return registry;
}

async function packageManagerPreflightReport(
  run: PreflightRun,
  base: ReturnType<typeof reportBase>,
  currentVersion: string,
): Promise<UpdatePreflightReport> {
  const { deps, correlationId } = run;
  const registry = await checkedRegistry(deps, currentVersion, correlationId);
  if (registry.status !== "ok" || registry.latestVersion === undefined) {
    return degradedRegistryReport(base, registry);
  }
  const versionComparison = compareSemver(registry.latestVersion, currentVersion);
  if (versionComparison <= 0) {
    const reportedVersion = versionComparison < 0 ? currentVersion : registry.latestVersion;
    const github = await fetchGitHubRelease(deps, reportedVersion, correlationId);
    return currentVersionReport(base, reportedVersion, registry, github);
  }
  return updateAvailableReport(run, base, currentVersion, registry.latestVersion, registry);
}

export async function runUpdatePreflight(
  deps: UiHandlerDeps,
  options: UpdatePreflightRuntimeOptions = {},
  correlationId?: string,
  reading: PreflightReading = "asked",
): Promise<UpdatePreflightReport> {
  const currentVersion =
    typeof options.currentVersion === "function"
      ? options.currentVersion()
      : (options.currentVersion ?? SDK_VERSION);
  const checkedAt = (options.clock?.() ?? new Date()).toISOString();
  const base = reportBase(currentVersion, checkedAt);
  const modeStartedAt = performance.now();
  const mode = installModeForPreflight(deps, options);
  recordUpdateInstallMode(
    deps.activityLog,
    mode,
    "preflight",
    Math.round(performance.now() - modeStartedAt),
    correlationId,
  );
  const portableReport = await portableModePreflightReport(
    deps,
    base,
    currentVersion,
    mode,
    options,
    correlationId,
  );
  const report =
    portableReport ??
    (await packageManagerPreflightReport(
      { deps, options, mode, reading, correlationId },
      base,
      currentVersion,
    ));
  recordReleaseNotesProjection(deps.activityLog, report, correlationId);
  const candidate = options.candidateAuthority?.issue(report, mode, correlationId);
  return candidate === undefined ? report : { ...report, candidate };
}

/** What the registry did not hand over now. A full disk or a locked folder is news, not a gap. */
const UNREAD_PACKAGE: ReadonlySet<string> = new Set([
  "package-sign-in-required",
  "package-checksum-mismatch",
  "package-unreadable",
  "package-download-failed",
]);

/** A check that could not read something now; an earlier one that could is worth more than it. */
function readingFailed(report: UpdatePreflightReport): boolean {
  // The portable kind reads its release from GitHub and does not use the registry.
  const source =
    report.registryStatus === "not-used" ? report.releaseMetadataStatus : report.registryStatus;
  return (
    report.packageSourceCause !== undefined ||
    source === "unavailable" ||
    source === "malformed" ||
    report.blockers.some(({ code }) => UNREAD_PACKAGE.has(code))
  );
}

const RETRY_DELAY_MS = 60 * 60_000;
const DAILY_INTERVAL_MS = 24 * RETRY_DELAY_MS;

function preflightTime(options: UpdatePreflightRuntimeOptions): number {
  return (options.clock?.() ?? new Date()).getTime();
}

// A candidate is valid for minutes, the window may be opened again hours later.
function withLiveCandidate(
  options: UpdatePreflightRuntimeOptions,
  deps: UiHandlerDeps,
  report: UpdatePreflightReport,
  correlationId: string | undefined,
): UpdatePreflightReport {
  const { candidate, ...bare } = report;
  if (candidate === undefined || Date.parse(candidate.expiresAt) > preflightTime(options))
    return report;
  const mode = installModeForPreflight(deps, options);
  const renewed = options.candidateAuthority?.issue(bare, mode, correlationId);
  return renewed === undefined ? bare : { ...bare, candidate: renewed };
}

type ReportReader = (
  deps: UiHandlerDeps,
  correlationId: string | undefined,
  reading: PreflightReading,
) => Promise<UpdatePreflightReport>;

function createReportReader(options: UpdatePreflightRuntimeOptions): ReportReader {
  let shown: UpdatePreflightReport | undefined;
  let nextCheckAt = 0;
  let pending: Promise<UpdatePreflightReport> | undefined;

  async function check(
    deps: UiHandlerDeps,
    correlationId: string | undefined,
    reading: PreflightReading,
  ): Promise<UpdatePreflightReport> {
    const report = await runUpdatePreflight(deps, options, correlationId, reading);
    if (readingFailed(report)) {
      nextCheckAt = Math.max(nextCheckAt, preflightTime(options) + RETRY_DELAY_MS);
      if (shown !== undefined && !readingFailed(shown)) {
        if (reading === "asked") return report;
        shown = withLiveCandidate(options, deps, shown, correlationId);
        return shown;
      }
    } else {
      nextCheckAt = preflightTime(options) + DAILY_INTERVAL_MS;
    }
    shown = report;
    return report;
  }

  // Every window uses the same service. Recheck the deadline after waiting for another
  // reader or a manual check, including when several windows resume together after sleep.
  return async function read(
    deps: UiHandlerDeps,
    correlationId: string | undefined,
    reading: PreflightReading,
  ): Promise<UpdatePreflightReport> {
    // A report that is still current is handed out at once; a check somebody else asked for can
    // take long and must not hold the other windows.
    const current = (): UpdatePreflightReport | undefined =>
      reading === "passive" && preflightTime(options) < nextCheckAt ? shown : undefined;
    // Another reader's check is awaited and the deadline read again. No await may sit between
    // the last look at `pending` and starting one, or two woken readers would both check.
    if (current() === undefined && pending !== undefined) {
      await pending;
      return read(deps, correlationId, reading);
    }
    const cached = current();
    if (cached !== undefined) {
      shown = withLiveCandidate(options, deps, cached, correlationId);
      return shown;
    }
    pending = check(deps, correlationId, reading);
    try {
      return await pending;
    } finally {
      pending = undefined;
    }
  };
}

export function createUpdatePreflightService(
  options: UpdatePreflightRuntimeOptions = {},
): UpdatePreflightService {
  const read = createReportReader(options);
  return {
    getStartupReport(deps, correlationId): Promise<UpdatePreflightReport> {
      return read(deps, correlationId, "passive");
    },
    runManualCheck(deps, correlationId): Promise<UpdatePreflightReport> {
      return read(deps, correlationId, "asked");
    },
    // Asks again before the update starts. It never loads a version the person has not seen.
    runValidationCheck(deps): Promise<UpdatePreflightReport> {
      return runUpdatePreflight(
        deps,
        { ...options, candidateAuthority: undefined },
        undefined,
        "passive",
      );
    },
  };
}

// Encapsulates the deps->service cache behind a small factory boundary (rather than a bare
// module-global WeakMap) so identity-based test isolation is an explicit contract of this
// module, not an accident of file-scope state.
function createDefaultServiceRegistry(): {
  resolve(deps: UiHandlerDeps): UpdatePreflightService;
} {
  const perDepsServices = new WeakMap<UiHandlerDeps, UpdatePreflightService>();
  return {
    resolve(deps: UiHandlerDeps): UpdatePreflightService {
      const existing = perDepsServices.get(deps);
      if (existing !== undefined) return existing;
      const created = createUpdatePreflightService();
      perDepsServices.set(deps, created);
      return created;
    },
  };
}

const defaultServiceRegistry = createDefaultServiceRegistry();

export function resolveUpdatePreflightService(deps: UiHandlerDeps): UpdatePreflightService {
  if (deps.updatePreflight !== undefined) return deps.updatePreflight;
  return defaultServiceRegistry.resolve(deps);
}

export async function handleGetUpdatePreflight(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return {
    status: 200,
    body: await resolveUpdatePreflightService(deps).getStartupReport(deps, ctx.correlationId),
  };
}

export async function handlePostUpdatePreflightCheck(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return {
    status: 200,
    body: await resolveUpdatePreflightService(deps).runManualCheck(deps, ctx.correlationId),
  };
}
