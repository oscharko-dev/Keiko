import { gatewayFetch, readJsonCapped } from "@oscharko-dev/keiko-model-gateway/internal/http";
import {
  type ReleaseImpactCatalog,
  type UpdatePreflightBlocker,
  type UpdatePreflightPortableInstallability,
  type UpdatePreflightReleaseSummary,
  type UpdatePortableTarget,
} from "@oscharko-dev/keiko-contracts";
import type { UiHandlerDeps } from "./deps.js";
import { currentGatewayEgressConfig } from "./redaction-secrets.js";
import { recordPortableFetchFailure } from "./update-preflight-activity.js";
import { resolvePortableAsset } from "./update-preflight-portable-evidence.js";
import {
  type GitHubAsset,
  type PortableRelease,
  PortableAssetRedirectError,
  fetchWithPortableRetry,
  portableReleaseUrl,
  portableReleaseOrigin,
  portableBlocker,
  releaseFetchFailureReason,
  requiredAssetName,
} from "./update-preflight-portable-shared.js";
import {
  compareSemver,
  githubReleaseSummary,
  isRecord,
  isStableVersion,
  validateGitHubRelease,
} from "./update-preflight-registry.js";
import { processServerLogSink } from "./process-log-sink.js";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import { updateEgress } from "./package-source-resolution.js";
import {
  ReleaseAssetUnavailable,
  releaseResponseFailure,
  releaseRequestFailure,
  type ReleaseFailure,
} from "./update-preflight-release-failure.js";

const MAX_RELEASE_METADATA_BYTES = 256_000;
const UPDATE_PREFLIGHT_TIMEOUT_MS = 8_000;
const PORTABLE_RELEASE_DEADLINE_MS = 30_000;

interface PortableReleaseMetadata extends PortableRelease {
  readonly release: UpdatePreflightReleaseSummary;
}

type LatestReleaseFetch =
  | {
      readonly status: "ok";
      readonly release: PortableReleaseMetadata;
    }
  | {
      readonly status: "unavailable";
      readonly failureDetails: ReleaseFailure;
    }
  | {
      readonly status: "malformed";
    };

export type PortableGitHubReleaseOutcome =
  | {
      readonly status: "unavailable" | "malformed";
      readonly failureDetails?: ReleaseFailure;
      readonly warning: string;
      readonly blockers: readonly UpdatePreflightBlocker[];
    }
  | {
      readonly status: "live";
      readonly releaseImpactCatalog?: ReleaseImpactCatalog | undefined;
      readonly targetVersion: string;
      readonly release: UpdatePreflightReleaseSummary;
      readonly portableAsset: UpdatePreflightPortableInstallability;
      readonly blockers: readonly UpdatePreflightBlocker[];
      readonly warnings: readonly string[];
    };

function validDownloadUrl(value: unknown): value is string {
  try {
    if (typeof value !== "string" || value.length === 0) return false;
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseAsset(raw: unknown): GitHubAsset | undefined {
  if (!isRecord(raw)) return undefined;
  const id = positiveInteger(raw.id);
  const name = nonEmptyString(raw.name);
  const size = positiveInteger(raw.size);
  const downloadUrl = raw.browser_download_url;
  if (id === undefined || name === undefined || size === undefined) return undefined;
  if (!validDownloadUrl(downloadUrl)) return undefined;
  return {
    id,
    name,
    size,
    downloadUrl,
  };
}

function parseAssets(raw: unknown): readonly GitHubAsset[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const assets = raw.map(parseAsset);
  return assets.every((asset): asset is GitHubAsset => asset !== undefined) ? assets : undefined;
}

function targetVersionFromTag(tag: unknown): string | undefined {
  if (typeof tag !== "string" || !tag.startsWith("v")) return undefined;
  const version = tag.slice(1);
  return isStableVersion(version) ? version : undefined;
}

function validateRelease(raw: unknown): PortableReleaseMetadata | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.draft === true || raw.prerelease === true) return undefined;
  const id = raw.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return undefined;
  const targetVersion = targetVersionFromTag(raw.tag_name);
  if (targetVersion === undefined) return undefined;
  const release = validateGitHubRelease(raw, targetVersion);
  const assets = parseAssets(raw.assets);
  if (release === undefined || assets === undefined) return undefined;
  return { id, targetVersion, release: githubReleaseSummary(release), assets };
}

function unavailableOutcome(failureDetails: ReleaseFailure): PortableGitHubReleaseOutcome {
  return {
    status: "unavailable",
    failureDetails,
    warning: "Release asset metadata is unavailable for portable updates.",
    blockers: [
      portableBlocker(
        "portable-release-unavailable",
        "Release asset metadata is unavailable for portable updates.",
      ),
    ],
  };
}

function malformedOutcome(): PortableGitHubReleaseOutcome {
  return {
    status: "malformed",
    warning: "Release asset metadata was malformed for portable updates.",
    blockers: [
      portableBlocker(
        "portable-release-malformed",
        "Release asset metadata was malformed for portable updates.",
      ),
    ],
  };
}

async function fetchLatestRelease(
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): Promise<LatestReleaseFetch> {
  const deadlineAt = Date.now() + PORTABLE_RELEASE_DEADLINE_MS;
  const response = await fetchWithPortableRetry(
    () =>
      gatewayFetch(portableReleaseUrl(deps.env, "latest"), {
        method: "GET",
        headers: { Accept: "application/vnd.github+json", "User-Agent": "Keiko" },
        fetchImpl: deps.gatewayReadinessFetch,
        log: deps.activityLog ?? processServerLogSink(),
        logContext: { correlationId: correlationId ?? UNKNOWN_CORRELATION_ID },
        timeoutMs: Math.max(1, Math.min(UPDATE_PREFLIGHT_TIMEOUT_MS, deadlineAt - Date.now())),
        maxResponseBytes: MAX_RELEASE_METADATA_BYTES,
        egress: updateEgress(currentGatewayEgressConfig(deps)),
      }),
    { deadlineAt },
  );
  if (!response.ok) {
    await response.body?.cancel();
    return {
      status: "unavailable",
      failureDetails: releaseResponseFailure(response, portableReleaseOrigin(deps.env) ?? "github"),
    };
  }
  const release = validateRelease(await readJsonCapped(response, MAX_RELEASE_METADATA_BYTES));
  return release === undefined ? { status: "malformed" } : { status: "ok", release };
}

function notNeededOutcome(
  release: PortableReleaseMetadata,
  target: UpdatePortableTarget,
): PortableGitHubReleaseOutcome {
  return {
    status: "live",
    targetVersion: release.targetVersion,
    release: release.release,
    portableAsset: {
      source: "github-release-asset",
      target,
      requiredAssetName: requiredAssetName(target),
      status: "not-needed",
    },
    blockers: [],
    warnings: [],
  };
}

async function checkedLatestRelease(
  deps: UiHandlerDeps,
  target: UpdatePortableTarget,
  correlationId: string | undefined,
): Promise<LatestReleaseFetch> {
  try {
    return await fetchLatestRelease(deps, correlationId);
  } catch (error) {
    recordPortableFetchFailure(
      deps.activityLog,
      target,
      "release-metadata",
      releaseFetchFailureReason(error),
      correlationId,
      portableReleaseOrigin(deps.env),
    );
    const failureDetails =
      error instanceof PortableAssetRedirectError
        ? {}
        : releaseRequestFailure(error, portableReleaseOrigin(deps.env) ?? "github");
    return { status: "unavailable", failureDetails };
  }
}

export async function fetchPortableGitHubReleaseAssets(
  deps: UiHandlerDeps,
  currentVersion: string,
  target: UpdatePortableTarget,
  correlationId?: string,
): Promise<PortableGitHubReleaseOutcome> {
  const result = await checkedLatestRelease(deps, target, correlationId);
  if (result.status === "unavailable") return unavailableOutcome(result.failureDetails);
  if (result.status === "malformed") return malformedOutcome();
  if (compareSemver(result.release.targetVersion, currentVersion) <= 0) {
    return notNeededOutcome(result.release, target);
  }
  try {
    const resolution = await resolvePortableAsset(deps, result.release, target, correlationId);
    return {
      status: "live",
      targetVersion: result.release.targetVersion,
      release: result.release.release,
      portableAsset: resolution.installability,
      releaseImpactCatalog: resolution.releaseImpactCatalog,
      blockers: resolution.blockers,
      warnings: resolution.warnings,
    };
  } catch (error) {
    if (error instanceof ReleaseAssetUnavailable) return unavailableOutcome(error.failure);
    recordPortableFetchFailure(
      deps.activityLog,
      target,
      "release-evidence",
      releaseFetchFailureReason(error),
      correlationId,
      portableReleaseOrigin(deps.env),
    );
    return unavailableOutcome({});
  }
}
