import type {
  ReleaseImpactCatalog,
  ReleaseImpactEntry,
  ReleaseImpactPriority,
  ReleaseImpactPublishGate,
  ReleaseImpactRemediation,
  ReleaseImpactStateImpact,
  UpdatePreflightBlocker,
  UpdatePreflightImpactEntry,
  UpdatePreflightImpactSummary,
  UpdatePreflightSeverity,
} from "@oscharko-dev/keiko-contracts";
import {
  PACKAGE_NAME,
  compareSemver,
  isStableVersion,
  normalizeText,
  uniqueStrings,
} from "./update-preflight-registry.js";

const REQUIRED_PUBLISH_GATES: readonly ReleaseImpactPublishGate[] = [
  "version-consistency",
  "publish-manifests",
  "release-impact",
  "package-surface",
  "qi-supply-chain",
];
// Installed readers require these canonical audit-reference forms for reviews and owner comments
// (#3054). The reference is not independent approval authority: ADR-0177 retired live GitHub
// authorship verification. Protected release delivery and authenticated manifests establish trust;
// catalog producers retain this shape so existing readers recognize the reviewed target.
const RUNTIME_APPROVAL_REFERENCE_PATTERN =
  /^github-(?:pr-review|issue-comment):([^#/\s]+\/[^#/\s]+)#\d+#\d+$/u;

export interface CatalogImpactResolution {
  readonly impact?: UpdatePreflightImpactSummary;
  readonly targetReviewed: boolean;
  readonly blockers: readonly UpdatePreflightBlocker[];
  readonly severity: UpdatePreflightSeverity;
}

function stateImpactKey(value: ReleaseImpactStateImpact): string {
  return [
    value.store,
    normalizeText(value.description),
    value.remediation,
    value.userActionRequired ? "1" : "0",
  ].join("\u0000");
}

function dedupeStateImpact(
  values: readonly ReleaseImpactStateImpact[],
): readonly ReleaseImpactStateImpact[] {
  const seen = new Set<string>();
  const out: ReleaseImpactStateImpact[] = [];
  for (const value of values) {
    const key = stateImpactKey(value);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

function remediationsFrom(
  entries: readonly UpdatePreflightImpactEntry[],
): readonly ReleaseImpactRemediation[] {
  const out: ReleaseImpactRemediation[] = [];
  for (const entry of entries) {
    if (!out.includes(entry.remediation)) {
      out.push(entry.remediation);
    }
  }
  return out;
}

function uniqueStores(entries: readonly ReleaseImpactEntry[]): readonly string[] {
  return uniqueStrings(
    entries.flatMap((entry) => [
      ...entry.affectedStateStores,
      ...entry.stateImpact.map((impact) => impact.store),
    ]),
  );
}

function releaseNoteBullets(entry: ReleaseImpactEntry): readonly string[] {
  if (!entry.defaultPatchNotes) return [];
  if (entry.internalOnly && !entry.observableImpact) return [];
  return uniqueStrings(entry.releaseNoteBullets);
}

function releaseMetadataReviewed(entry: ReleaseImpactEntry): boolean {
  return (
    entry.releaseTag === `v${entry.packageVersion}` &&
    entry.review.status === "reviewed" &&
    entry.review.reviewer === "release-owner" &&
    entry.review.humanApproved &&
    RUNTIME_APPROVAL_REFERENCE_PATTERN.test(entry.review.approvalReference) &&
    REQUIRED_PUBLISH_GATES.every((gate) => entry.publishGates.includes(gate))
  );
}

function severityRank(severity: UpdatePreflightSeverity): number {
  return ["none", "low", "normal", "high", "critical"].indexOf(severity);
}

export function maxSeverity(values: readonly UpdatePreflightSeverity[]): UpdatePreflightSeverity {
  return values.reduce<UpdatePreflightSeverity>(
    (max, value) => (severityRank(value) > severityRank(max) ? value : max),
    "none",
  );
}

function severityFromPriority(priority: ReleaseImpactPriority): UpdatePreflightSeverity {
  if (priority === "critical") return "critical";
  if (priority === "high") return "high";
  if (priority === "normal") return "normal";
  return "low";
}

function minimumVersion(values: readonly string[]): string | undefined {
  return values.reduce<string | undefined>(
    (min, value) => (min === undefined || compareSemver(value, min) < 0 ? value : min),
    undefined,
  );
}

function highestVersion(values: readonly string[]): string | undefined {
  return values.reduce<string | undefined>(
    (max, value) => (max === undefined || compareSemver(value, max) > 0 ? value : max),
    undefined,
  );
}

function severityFromEntries(entries: readonly ReleaseImpactEntry[]): UpdatePreflightSeverity {
  return maxSeverity(
    entries.map((entry) => {
      if (
        entry.userActionRequired ||
        entry.stateImpact.some((impact) => impact.userActionRequired)
      ) {
        return maxSeverity(["normal", severityFromPriority(entry.releaseNotePriority)]);
      }
      return severityFromPriority(entry.releaseNotePriority);
    }),
  );
}

export function blocker(
  code: UpdatePreflightBlocker["code"],
  message: string,
  severity: UpdatePreflightSeverity,
  userActionRequired: boolean,
): UpdatePreflightBlocker {
  return { code, message, severity, userActionRequired };
}

function blockerKey(value: UpdatePreflightBlocker): string {
  return `${value.code}\u0000${value.message}`;
}

export function uniqueBlockers(
  values: readonly UpdatePreflightBlocker[],
): readonly UpdatePreflightBlocker[] {
  const seen = new Set<string>();
  const out: UpdatePreflightBlocker[] = [];
  for (const value of values) {
    const key = blockerKey(value);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

/**
 * An internal record with no observable impact describes repository machinery, not the product an
 * operator is updating — the portable staging contract is one. It says nothing about whether the
 * update may run, and `releaseNoteBullets` already omits it from what the operator is shown for
 * exactly that reason. Aggregating its `oneClickEligible: false` into the operator's blockers made
 * every historical staging record permanently disable the governed update for anyone below its
 * version (Codex finding on #3054). The customer-facing records in the range still decide.
 */
function describesOperatorUpdate(entry: ReleaseImpactEntry): boolean {
  return !entry.internalOnly || entry.observableImpact;
}

function blockersFromEntries(
  entries: readonly ReleaseImpactEntry[],
): readonly UpdatePreflightBlocker[] {
  return uniqueBlockers(
    entries.flatMap((entry) => {
      const blockers: UpdatePreflightBlocker[] = [];
      if (!entry.oneClickEligible) {
        blockers.push(
          blocker(
            "one-click-ineligible",
            "The target release is not marked eligible for one-click update execution.",
            "normal",
            true,
          ),
        );
      }
      if (entry.remediation === "manual-review-required") {
        blockers.push(
          blocker(
            "manual-review-required",
            "The target release requires manual review before update execution.",
            "high",
            true,
          ),
        );
      }
      if (entry.breakingException !== undefined && !entry.breakingException.verifiedCarryForward) {
        blockers.push(
          blocker(
            "breaking-exception-manual",
            entry.breakingException.warningText,
            "critical",
            true,
          ),
        );
      }
      return blockers;
    }),
  );
}

function supportedFromBlocker(
  entries: readonly ReleaseImpactEntry[],
  currentVersion: string,
): UpdatePreflightBlocker | undefined {
  const floor = highestVersion(
    entries
      .map((entry) => minimumVersion(entry.supportedFrom))
      .filter((value): value is string => value !== undefined),
  );
  if (floor === undefined) {
    return blocker(
      "one-click-ineligible",
      "The target release does not include a reviewed supported forward path.",
      "normal",
      true,
    );
  }
  if (compareSemver(currentVersion, floor) < 0) {
    return blocker(
      "one-click-ineligible",
      `The target release is not eligible for one-click update execution from installed version ${currentVersion}; the reviewed supported forward path starts at ${floor}.`,
      "normal",
      true,
    );
  }
  return undefined;
}

function missingImpactResolution(targetReviewed = false): CatalogImpactResolution {
  return {
    targetReviewed,
    severity: "normal",
    blockers: [
      blocker(
        "release-impact-missing",
        "Reviewed release-impact metadata is not available for the target version.",
        "normal",
        true,
      ),
    ],
  };
}

const PACKAGE_REVIEW_MESSAGES = {
  "release-impact-not-loaded":
    "What the new version changes has not been read yet. Check for updates to read it.",
  "release-impact-missing":
    "Reviewed release-impact metadata is not available for the target version.",
  "one-click-ineligible":
    "The downloaded package is not the expected one or changes how Keiko is installed, so it cannot replace this installation itself.",
  "package-manager-unavailable":
    "npm could not be started on this computer, so Keiko cannot fetch the new version itself.",
  "package-folder-not-writable":
    "This account may not write to the folder Keiko is installed in. Nothing was changed.",
  "package-disk-space-low":
    "There is not enough free disk space for the new version beside the current one.",
  "package-sign-in-required":
    "Your npm registry asks for a sign-in or does not allow this account to download Keiko.",
  "package-checksum-mismatch":
    "The downloaded package does not match its published checksum. It was discarded.",
  "package-unreadable":
    "The downloaded package could not be read, so Keiko cannot tell what it changes. It was discarded.",
  "package-download-failed": "The new version could not be downloaded from your npm registry.",
} as const satisfies Partial<Record<UpdatePreflightBlocker["code"], string>>;

/** The target is known, but what it changes is not: no impact, one reason, and never one-click. */
export function packageReviewBlocked(
  code: keyof typeof PACKAGE_REVIEW_MESSAGES,
): CatalogImpactResolution {
  const message = PACKAGE_REVIEW_MESSAGES[code];
  const asked = code !== "release-impact-not-loaded";
  return {
    targetReviewed: false,
    severity: "normal",
    blockers: [blocker(code, message, "normal", asked)],
  };
}

function matchingImpactEntries(
  catalog: ReleaseImpactCatalog,
  currentVersion: string,
  targetVersion: string,
): readonly ReleaseImpactEntry[] {
  return catalog.entries
    .filter(
      (entry) =>
        releaseMetadataReviewed(entry) &&
        entry.packageName === PACKAGE_NAME &&
        isStableVersion(entry.packageVersion) &&
        compareSemver(entry.packageVersion, currentVersion) > 0 &&
        compareSemver(entry.packageVersion, targetVersion) <= 0,
    )
    .sort((left, right) => compareSemver(left.packageVersion, right.packageVersion));
}

function buildImpactEntry(entry: ReleaseImpactEntry): UpdatePreflightImpactEntry {
  return {
    packageVersion: entry.packageVersion,
    releaseTag: entry.releaseTag,
    summary: normalizeText(entry.userVisibleSummary),
    releaseNoteBullets: releaseNoteBullets(entry),
    stateImpact: dedupeStateImpact(entry.stateImpact),
    userActionRequired:
      entry.userActionRequired || entry.stateImpact.some((item) => item.userActionRequired),
    remediation: entry.remediation,
  };
}

function buildImpactSummary(entries: readonly ReleaseImpactEntry[]): UpdatePreflightImpactSummary {
  const impactEntries = entries.map(buildImpactEntry);
  return {
    entries: impactEntries,
    releaseNoteBullets: uniqueStrings(impactEntries.flatMap((entry) => entry.releaseNoteBullets)),
    stateImpact: dedupeStateImpact(impactEntries.flatMap((entry) => entry.stateImpact)),
    affectedStateStores: uniqueStores(entries),
    userActionRequired: impactEntries.some((entry) => entry.userActionRequired),
    remediations: remediationsFrom(impactEntries),
  };
}

export function impactFromCatalog(
  catalog: ReleaseImpactCatalog | undefined,
  currentVersion: string,
  targetVersion: string,
): CatalogImpactResolution {
  if (catalog === undefined) {
    return missingImpactResolution();
  }
  // The whole resolution speaks about the OPERATOR's update, so internal machinery records are
  // filtered out ONCE, here, before any aggregation. A localized filter in the blocker path
  // alone would still let an internal staging record shape the summary, the severity, and the
  // supported-from floor of the operator report (Codex findings on #3054). A target whose only
  // reviewed record is internal is missing its metadata, which is what it reports.
  const operatorEntries = matchingImpactEntries(catalog, currentVersion, targetVersion).filter(
    describesOperatorUpdate,
  );
  const targetReviewed = operatorEntries.some((entry) => entry.packageVersion === targetVersion);
  if (!targetReviewed) {
    return missingImpactResolution(targetReviewed);
  }
  const supportBlocker = supportedFromBlocker(operatorEntries, currentVersion);
  return {
    impact: buildImpactSummary(operatorEntries),
    targetReviewed,
    severity: severityFromEntries(operatorEntries),
    blockers: uniqueBlockers([
      ...blockersFromEntries(operatorEntries),
      ...(supportBlocker !== undefined ? [supportBlocker] : []),
    ]),
  };
}
