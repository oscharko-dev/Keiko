import type { ReleaseImpactCatalog } from "@oscharko-dev/keiko-contracts";
import {
  isProductVersion,
  isStableProductVersion,
} from "@oscharko-dev/keiko-contracts/runtime/version";
import { validateBundledCatalog } from "./update-preflight-catalog.js";
import { compareSemver, isRecord } from "./update-preflight-registry.js";

/** Future impact is authoritative only inside the already authenticated release manifest. */
export function portableReleaseImpactCatalog(
  impact: unknown,
  targetVersion: string,
  releaseTrustVerified: boolean,
): ReleaseImpactCatalog | undefined {
  if (!releaseTrustVerified || !isRecord(impact)) return undefined;
  const catalog = shippedReleaseImpactCatalog(impact.catalog, targetVersion);
  const target = catalog?.entries.find(({ id }) => id === impact.entryId);
  if (target?.packageVersion !== targetVersion || target.releaseTag !== `v${targetVersion}`)
    return undefined;
  return catalog;
}

/**
 * The catalog a published release carries about itself. It is accepted whole or not at all: every
 * entry of a stable version valid, no duplicate, none for a version above the release, and one for the release itself.
 * The caller has authenticated the release (portable: its signed manifest; npm: the registry's
 * integrity value, checked by npm).
 */
export function shippedReleaseImpactCatalog(
  raw: unknown,
  targetVersion: string,
): ReleaseImpactCatalog | undefined {
  if (!isRecord(raw)) return undefined;
  const catalog = completeCatalog(raw);
  if (catalog === undefined) return undefined;
  const versions = catalog.entries.map(({ packageVersion }) => packageVersion);
  if (versions.some((version) => compareSemver(version, targetVersion) > 0)) return undefined;
  return versions.includes(targetVersion) ? catalog : undefined;
}

/** A beta is never an update of a stable Keiko; the portable build leaves its entry out as well. */
function describesPrerelease(entry: unknown): boolean {
  if (!isRecord(entry) || typeof entry.packageVersion !== "string") return false;
  return isProductVersion(entry.packageVersion) && !isStableProductVersion(entry.packageVersion);
}

function completeCatalog(raw: Record<string, unknown>): ReleaseImpactCatalog | undefined {
  if (!Array.isArray(raw.entries)) return undefined;
  const entries: readonly unknown[] = raw.entries.filter((entry) => !describesPrerelease(entry));
  const catalog = validateBundledCatalog({ ...raw, entries });
  if (catalog?.entries.length !== entries.length) return undefined;
  const ids = new Set(catalog.entries.map(({ id }) => id));
  return ids.size === catalog.entries.length ? catalog : undefined;
}

export function portableImpactMetadataValid(
  impact: unknown,
  catalog: ReleaseImpactCatalog | undefined,
): boolean {
  return !isRecord(impact) || impact.catalog === undefined || catalog !== undefined;
}
