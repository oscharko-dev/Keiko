#!/usr/bin/env node
import { publicationChannel, primaryPublicationEntry } from "./lib/release-channel.mjs";

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { changelogReleaseText, changelogRuleFailures } from "./lib/changelog-release.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { compareStableVersions, parseStableVersion } from "./lib/stable-version.mjs";
import {
  PORTABLE_RELEASE_TARGET_NAMES,
  portableRuntimeContractMatches,
} from "./portable-runtime.mjs";

export const releaseImpactCatalogFile = "release-impact.catalog.json";
export const releaseImpactSchemaVersion = 1;
export const releaseImpactBaselineVersion = "0.2.0";

const repoRoot = resolve(import.meta.dirname, "..");
const semverPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/u;
const releaseCategories = new Set([
  "critical-security",
  "update-notes",
  "state-or-compatibility-changes",
  "new-additions",
  "improvements",
  "fixes",
  "ui-polish",
  "internal-only",
]);
const releasePriorities = new Set(["critical", "high", "normal", "low", "internal"]);
const remediations = new Set([
  "no-action-required",
  "restart-required",
  "repair-required",
  "local-knowledge-reindex-required",
  "migration-required",
  "manual-review-required",
]);
const userVisibleChanges = new Set([
  "none",
  "observable",
  "behavioral",
  "security",
  "compatibility",
]);
const publishGates = new Set([
  "version-consistency",
  "publish-manifests",
  "release-impact",
  "workspace-supply-chain",
  "package-surface",
  "qi-supply-chain",
  "install-smoke",
]);
const requiredStablePublishGates = [
  "version-consistency",
  "publish-manifests",
  "release-impact",
  "workspace-supply-chain",
  "package-surface",
  "qi-supply-chain",
  "install-smoke",
];
const releaseOwners = new Set(["release-owner"]);

function failure(message) {
  return `release-impact: ${message}`;
}

function readJson(root, relativePath, failures) {
  const path = join(root, relativePath);
  if (!existsSync(path)) {
    failures.push(failure(`${relativePath} is missing.`));
    return undefined;
  }
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    failures.push(failure(`${relativePath} is not valid JSON: ${error.message}`));
    return undefined;
  }
}

function objectRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringArray(value) {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function requireString(entry, field, index, failures) {
  if (!nonEmptyString(entry[field])) {
    failures.push(failure(`entries[${String(index)}].${field} must be a non-empty string.`));
  }
}

function requireBoolean(entry, field, index, failures) {
  if (typeof entry[field] !== "boolean") {
    failures.push(failure(`entries[${String(index)}].${field} must be true or false.`));
  }
}

function requireEnum(entry, field, values, index, failures) {
  if (!values.has(entry[field])) {
    failures.push(
      failure(
        `entries[${String(index)}].${field} has unsupported value ${JSON.stringify(entry[field])}.`,
      ),
    );
  }
}

function requireStringArray(entry, field, index, failures, options = {}) {
  const value = entry[field];
  if (!stringArray(value) || (options.nonEmpty === true && value.length === 0)) {
    failures.push(failure(`entries[${String(index)}].${field} must be a string array.`));
  }
}

function normalizedNote(note) {
  return note.trim().replace(/\s+/gu, " ").toLowerCase();
}

function stableJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableJson(entry)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function validateStateImpact(entry, index, failures) {
  if (!Array.isArray(entry.stateImpact)) {
    failures.push(failure(`entries[${String(index)}].stateImpact must be an array.`));
    return;
  }
  for (const [stateIndex, stateImpact] of entry.stateImpact.entries()) {
    validateStateImpactRecord(entry, stateImpact, index, stateIndex, failures);
  }
}

function validateStateImpactRecord(entry, stateImpact, index, stateIndex, failures) {
  const prefix = `entries[${String(index)}].stateImpact[${String(stateIndex)}]`;
  if (!objectRecord(stateImpact)) {
    failures.push(failure(`${prefix} must be an object.`));
    return;
  }
  for (const field of ["store", "description"]) {
    if (!nonEmptyString(stateImpact[field])) {
      failures.push(failure(`${prefix}.${field} must be a non-empty string.`));
    }
  }
  if (!remediations.has(stateImpact.remediation)) {
    failures.push(failure(`${prefix}.remediation must use the ADR-0099 remediation set.`));
  }
  if (typeof stateImpact.userActionRequired !== "boolean") {
    failures.push(failure(`${prefix}.userActionRequired must be true or false.`));
  }
  if (stateImpact.userActionRequired && stateImpact.remediation === "no-action-required") {
    failures.push(failure(`${prefix} contradicts user action with no-action remediation.`));
  }
  if (
    stringArray(entry.affectedStateStores) &&
    !entry.affectedStateStores.includes(stateImpact.store)
  ) {
    failures.push(failure(`${prefix}.store must also appear in affectedStateStores.`));
  }
}

function validateReview(entry, index, failures) {
  const review = entry.review;
  if (!objectRecord(review)) {
    failures.push(failure(`entries[${String(index)}].review must be an object.`));
    return;
  }
  for (const field of ["reviewer", "reviewedAt", "rationale", "approvalReference"]) {
    if (!nonEmptyString(review[field])) {
      failures.push(failure(`entries[${String(index)}].review.${field} must be non-empty.`));
    }
  }
  if (nonEmptyString(review.reviewer) && !releaseOwners.has(review.reviewer)) {
    failures.push(
      failure(`entries[${String(index)}].review.reviewer must be a trusted release owner.`),
    );
  }
  if (!["pending", "reviewed"].includes(review.status)) {
    failures.push(failure(`entries[${String(index)}].review.status must be pending or reviewed.`));
  }
  if (review.status !== "reviewed" || review.humanApproved !== true) {
    failures.push(failure(`entries[${String(index)}] must have human release-owner review.`));
  }
}

// The former GitHub-comment/PR-review approval-artifact enforcement — validatePublishApprovalReference,
// validateApprovalReferenceLive, and their fence/HTML/blockquote line walker — was retired here in
// favor of the git-level guardrails that already govern the release path: `dev` accepts only signed
// commits, only allowed release-owners (KEIKO_RELEASE_OWNER_GITHUB_LOGINS, oscharko today) can push,
// and the version-bump commit itself is the release-owner's signed approval. The structural review
// claim above (reviewer, humanApproved, reviewedAt, rationale, approvalReference non-empty) stays as
// the human-readable audit trail. Epic #3495 designed the release chain as "dev grün → publish, no
// ceremonial"; the enforcement removed here was the last piece that still forced a manual GitHub
// artifact contrary to that contract.

function validateBreakingException(entry, index, failures) {
  if (entry.breakingException === undefined) return;
  if (!objectRecord(entry.breakingException)) {
    failures.push(failure(`entries[${String(index)}].breakingException must be an object.`));
    return;
  }
  for (const field of ["rationale", "warningText"]) {
    if (!nonEmptyString(entry.breakingException[field])) {
      failures.push(failure(`entries[${String(index)}].breakingException.${field} is required.`));
    }
  }
  if (entry.oneClickEligible && entry.breakingException.verifiedCarryForward !== true) {
    failures.push(
      failure(
        `entries[${String(index)}] cannot be one-click eligible without carry-forward proof.`,
      ),
    );
  }
  if (
    entry.breakingException.verifiedCarryForward &&
    !nonEmptyString(entry.breakingException.carryForwardPath)
  ) {
    failures.push(
      failure(`entries[${String(index)}].breakingException.carryForwardPath is required.`),
    );
  }
}

function validateEntryShape(entry, index, failures) {
  if (!objectRecord(entry)) {
    failures.push(failure(`entries[${String(index)}] must be an object.`));
    return;
  }
  for (const field of [
    "id",
    "packageName",
    "packageVersion",
    "registry",
    "releaseTag",
    "userVisibleSummary",
    "remediation",
  ]) {
    requireString(entry, field, index, failures);
  }
  for (const field of [
    "userActionRequired",
    "internalOnly",
    "observableImpact",
    "defaultPatchNotes",
    "oneClickEligible",
  ]) {
    requireBoolean(entry, field, index, failures);
  }
  requireEnum(entry, "releaseNoteCategory", releaseCategories, index, failures);
  requireEnum(entry, "releaseNotePriority", releasePriorities, index, failures);
  requireEnum(entry, "userVisibleChange", userVisibleChanges, index, failures);
  requireEnum(entry, "remediation", remediations, index, failures);
  requireStringArray(entry, "affectedStateStores", index, failures);
  requireStringArray(entry, "supportedFrom", index, failures, { nonEmpty: true });
  requireStringArray(entry, "releaseNoteBullets", index, failures, { nonEmpty: true });
  requireStringArray(entry, "publishGates", index, failures, { nonEmpty: true });
  validateStateImpact(entry, index, failures);
  validateReview(entry, index, failures);
  validateBreakingException(entry, index, failures);
}

function validateEntrySemantics(entry, index, failures) {
  validateReleaseBinding(entry, index, failures);
  validateSupportedFrom(entry, index, failures);
  validatePublishGateNames(entry, index, failures);
}

function validateReleaseBinding(entry, index, failures) {
  if (!semverPattern.test(entry.packageVersion)) {
    failures.push(failure(`entries[${String(index)}].packageVersion must be a semantic version.`));
  }
  if (entry.releaseTag !== `v${entry.packageVersion}`) {
    failures.push(failure(`entries[${String(index)}].releaseTag must equal v<packageVersion>.`));
  }
  const expectedTag = expectedDistTagForVersion(entry.packageVersion);
  if (entry.distTag !== expectedTag) {
    failures.push(
      failure(
        `entries[${String(index)}].distTag must be ${expectedTag} for ` +
          `${expectedTag === "beta" ? "prerelease versions" : "v1 updates"}.`,
      ),
    );
  }
  if (entry.registry !== "https://registry.npmjs.org/") {
    failures.push(
      failure(`entries[${String(index)}].registry must be https://registry.npmjs.org/.`),
    );
  }
}

function validateSupportedFrom(entry, index, failures) {
  if (stringArray(entry.supportedFrom)) {
    for (const version of entry.supportedFrom) {
      if (!semverPattern.test(version)) {
        failures.push(
          failure(`entries[${String(index)}].supportedFrom contains invalid version ${version}.`),
        );
      }
    }
  }
}

function validatePublishGateNames(entry, index, failures) {
  if (stringArray(entry.publishGates)) {
    for (const gate of entry.publishGates) {
      if (!publishGates.has(gate)) {
        failures.push(
          failure(`entries[${String(index)}].publishGates contains unknown gate ${gate}.`),
        );
      }
    }
  }
}

function validateContradictions(entry, index, failures) {
  validateUserActionRemediation(entry, index, failures);
  validateStateImpactCategory(entry, index, failures);
  validateInternalOnlyVisibility(entry, index, failures);
  validateExceptionRequirements(entry, index, failures);
  validateCorrectionMetadata(entry, index, failures);
}

function validateUserActionRemediation(entry, index, failures) {
  if (entry.userActionRequired && entry.remediation === "no-action-required") {
    failures.push(
      failure(`entries[${String(index)}] requires user action but has no remediation.`),
    );
  }
}

function validateStateImpactCategory(entry, index, failures) {
  const stateImpact = Array.isArray(entry.stateImpact) ? entry.stateImpact : [];
  if (entry.releaseNoteCategory === "state-or-compatibility-changes" && stateImpact.length === 0) {
    failures.push(
      failure(
        `entries[${String(index)}] must declare stateImpact for state or compatibility changes.`,
      ),
    );
  }
}

function validateInternalOnlyVisibility(entry, index, failures) {
  if (entry.internalOnly && !entry.observableImpact && entry.defaultPatchNotes) {
    failures.push(
      failure(
        `entries[${String(index)}] internal-only metadata must stay out of default patch notes.`,
      ),
    );
  }
  if (entry.internalOnly && !entry.observableImpact && entry.userVisibleChange !== "none") {
    failures.push(
      failure(
        `entries[${String(index)}] internal-only non-observable metadata cannot be user-visible.`,
      ),
    );
  }
}

function validateExceptionRequirements(entry, index, failures) {
  const exceptionRequired =
    entry.releaseNoteCategory === "critical-security" ||
    entry.releaseNotePriority === "critical" ||
    entry.remediation === "manual-review-required";
  if (exceptionRequired && !objectRecord(entry.breakingException)) {
    failures.push(
      failure(
        `entries[${String(index)}] requires breakingException metadata for critical or manual-review updates.`,
      ),
    );
  }
}

function validateCorrectionMetadata(entry, index, failures) {
  if (
    (entry.correctionOf !== undefined || entry.supersedes !== undefined) &&
    !nonEmptyString(entry.correctionRationale)
  ) {
    failures.push(
      failure(`entries[${String(index)}] correction records require correctionRationale.`),
    );
  }
}

function validateEntry(entry, index, failures) {
  validateEntryShape(entry, index, failures);
  if (!objectRecord(entry)) return;
  validateEntrySemantics(entry, index, failures);
  validateContradictions(entry, index, failures);
}

function validateCatalogShape(catalog, failures) {
  if (!objectRecord(catalog)) {
    failures.push(failure("catalog root must be an object."));
    return false;
  }
  if (catalog.schemaVersion !== releaseImpactSchemaVersion) {
    failures.push(failure(`schemaVersion must be ${String(releaseImpactSchemaVersion)}.`));
  }
  if (!Array.isArray(catalog.entries) || catalog.entries.length === 0) {
    failures.push(failure("entries must be a non-empty array."));
    return false;
  }
  return true;
}

function validateDuplicates(entries, failures) {
  const ids = new Set();
  const defaultNotes = new Map();
  const approvalReferences = new Map();
  for (const [index, entry] of entries.entries()) {
    if (!objectRecord(entry)) continue;
    recordUniqueId(entry, index, ids, failures);
    recordDefaultPatchNotes(entry, index, defaultNotes, failures);
    recordUniqueApprovalReference(entry, index, approvalReferences, failures);
  }
}

/**
 * One issue-comment approval artifact authorizes exactly one catalog record: copying an existing
 * owner comment reference into a newly appended entry would smuggle unreviewed metadata past the
 * publish gate (review finding on #3028). Scoped to the issue-comment form deliberately —
 * unchanged staging contracts reuse their historical PR-review reference across versions by
 * documented practice (see the 0.3.0 staging-contract entry's rationale).
 */
function recordUniqueApprovalReference(entry, index, approvalReferences, failures) {
  const reference = objectRecord(entry.review) ? entry.review.approvalReference : undefined;
  if (!nonEmptyString(reference) || !reference.startsWith("github-issue-comment:")) return;
  const previous = approvalReferences.get(reference);
  if (previous !== undefined) {
    failures.push(
      failure(
        `entries[${String(index)}].review.approvalReference duplicates entries[${String(previous)}] — one approval artifact cannot authorize two catalog records.`,
      ),
    );
    return;
  }
  approvalReferences.set(reference, index);
}

function validateCorrectionReferences(entries, failures) {
  const byId = new Map();
  for (const entry of entries) {
    if (objectRecord(entry) && nonEmptyString(entry.id)) byId.set(entry.id, entry);
  }
  for (const [index, entry] of entries.entries()) {
    if (!objectRecord(entry)) continue;
    validateSingleCorrectionReference(entry, index, byId, failures);
    validateSupersedingReferences(entry, index, byId, failures);
  }
}

function validateSingleCorrectionReference(entry, index, byId, failures) {
  if (entry.correctionOf === undefined) return;
  validateCorrectionTarget(entry, index, "correctionOf", entry.correctionOf, byId, failures);
}

function validateSupersedingReferences(entry, index, byId, failures) {
  if (entry.supersedes === undefined) return;
  if (!stringArray(entry.supersedes) || entry.supersedes.length === 0) {
    failures.push(
      failure(`entries[${String(index)}].supersedes must be a non-empty string array.`),
    );
    return;
  }
  for (const targetId of entry.supersedes) {
    validateCorrectionTarget(entry, index, "supersedes", targetId, byId, failures);
  }
}

function validateCorrectionTarget(entry, index, field, targetId, byId, failures) {
  if (!nonEmptyString(targetId)) {
    failures.push(failure(`entries[${String(index)}].${field} must reference a catalog entry id.`));
    return;
  }
  if (targetId === entry.id) {
    failures.push(failure(`entries[${String(index)}].${field} must not reference itself.`));
    return;
  }
  const target = byId.get(targetId);
  if (target === undefined) {
    failures.push(failure(`entries[${String(index)}].${field} references unknown id ${targetId}.`));
    return;
  }
  if (!sameReleaseKey(entry, target)) {
    failures.push(
      failure(`entries[${String(index)}].${field} must reference the same package release.`),
    );
  }
}

function sameReleaseKey(left, right) {
  return (
    left.packageName === right.packageName &&
    left.packageVersion === right.packageVersion &&
    left.distTag === right.distTag
  );
}

function recordUniqueId(entry, index, ids, failures) {
  if (!nonEmptyString(entry.id)) return;
  if (ids.has(entry.id)) {
    failures.push(failure(`entries[${String(index)}].id duplicates ${entry.id}.`));
  }
  ids.add(entry.id);
}

function recordDefaultPatchNotes(entry, index, defaultNotes, failures) {
  if (!entry.defaultPatchNotes || !Array.isArray(entry.releaseNoteBullets)) return;
  for (const note of entry.releaseNoteBullets) {
    const normalized = normalizedNote(String(note));
    const previous = defaultNotes.get(normalized);
    if (previous !== undefined) {
      failures.push(
        failure(
          `entries[${String(index)}] duplicates patch note from entries[${String(previous)}].`,
        ),
      );
    }
    defaultNotes.set(normalized, index);
  }
}

// A tagged run stages every portable target from the current package's entry and refuses a target its
// contract does not cover. Historical entries are left alone: each was right for its own release.
// The tagged release stages only from a current entry that carries the reviewed staging contract
// (reviewedStagingEntryMatches), so the primary entry of the current version must carry one here
// too; a correction or superseding record is a non-staging entry and may leave it out.
function validateStagingContract(entry, failures) {
  const contract = entry.portableRuntimeArtifactContract;
  if (contract === undefined) {
    if (!correctionEntry(entry)) {
      failures.push(
        failure(
          `${entry.id}: portableRuntimeArtifactContract is missing, so a tagged release would ` +
            "refuse to stage it.",
        ),
      );
    }
    return;
  }
  const uncovered = PORTABLE_RELEASE_TARGET_NAMES.filter(
    (target) => !portableRuntimeContractMatches(contract, target),
  );
  if (uncovered.length > 0) {
    failures.push(
      failure(
        `${entry.id}: portableRuntimeArtifactContract does not cover ${uncovered.join(", ")}, ` +
          "so a tagged release would refuse to stage it.",
      ),
    );
  }
}

function validateCurrentPackage(catalog, rootManifest, failures) {
  if (!objectRecord(rootManifest)) return;
  const current = catalog.entries.filter((entry) => currentPackageEntry(entry, rootManifest));
  const primary = current.filter((entry) => !correctionEntry(entry));
  if (primary.length === 0) {
    failures.push(
      failure(
        `${rootManifest.name}@${rootManifest.version} has no ` +
          `${expectedDistTagForVersion(rootManifest.version)} catalog entry.`,
      ),
    );
    return;
  }
  catalog.entries.forEach((entry, _index) => {
    if (!currentPackageEntry(entry, rootManifest)) return;
    validateCurrentEntry(entry, rootManifest, failures);
    validateRuntimeApprovalReference(entry, rootManifest, failures);
    validateStagingContract(entry, failures);
  });
}

// The update preflight admits a target release only when its reviewed record carries an approval
// reference of exactly this form (`RUNTIME_APPROVAL_REFERENCE_PATTERN` in
// packages/keiko-server/src/update-preflight-impact.ts). A stable release whose entry used any other
// form would tell every updating installation that its impact metadata is missing (#4491, 1.5.9).
const runtimeApprovalReferencePattern =
  /^github-(?:pr-review|issue-comment):([^#/\s]+\/[^#/\s]+)#\d+#\d+$/u;

function validateRuntimeApprovalReference(entry, rootManifest, failures) {
  if (expectedDistTagForVersion(rootManifest.version) !== "latest") return;
  const reference = objectRecord(entry.review) ? entry.review.approvalReference : undefined;
  if (nonEmptyString(reference) && runtimeApprovalReferencePattern.test(reference)) return;
  failures.push(
    failure(
      `${rootManifest.name}@${rootManifest.version} review.approvalReference must use the ` +
        "github-issue-comment:<owner>/<repo>#<issue>#<comment> or " +
        "github-pr-review:<owner>/<repo>#<pr>#<review> form the update preflight admits.",
    ),
  );
}

// The updater admits stable impact records through its latest contract, including after promotion.
function expectedDistTagForVersion(version) {
  return typeof version === "string" && version.includes("-") ? "beta" : "latest";
}

function currentPackageEntry(entry, rootManifest) {
  return (
    objectRecord(entry) &&
    entry.packageName === rootManifest.name &&
    entry.packageVersion === rootManifest.version &&
    entry.distTag === expectedDistTagForVersion(rootManifest.version)
  );
}

function correctionEntry(entry) {
  return objectRecord(entry) && !primaryPublicationEntry(entry);
}

function validateCurrentEntry(entry, rootManifest, failures) {
  if (entry.releaseTag !== `v${rootManifest.version}`) {
    failures.push(
      failure(`${rootManifest.name}@${rootManifest.version} is not tied to its release tag.`),
    );
  }
  if (
    !stringArray(entry.supportedFrom) ||
    !entry.supportedFrom.includes(releaseImpactBaselineVersion)
  ) {
    failures.push(
      failure(
        `${rootManifest.name}@${rootManifest.version} must include supportedFrom ${releaseImpactBaselineVersion}.`,
      ),
    );
  }
  if (!stringArray(entry.publishGates)) return;
  for (const gate of requiredStablePublishGates) {
    if (!entry.publishGates.includes(gate)) {
      failures.push(
        failure(`${rootManifest.name}@${rootManifest.version} must record publish gate ${gate}.`),
      );
    }
  }
}

function validateCatalogBundled(rootManifest, failures) {
  if (!objectRecord(rootManifest)) return;
  if (
    !Array.isArray(rootManifest.files) ||
    !rootManifest.files.includes(releaseImpactCatalogFile)
  ) {
    failures.push(failure(`package.json files must include ${releaseImpactCatalogFile}.`));
  }
}

function validateAppendOnly(catalog, previousCatalog, failures) {
  if (previousCatalog === undefined) return;
  if (!objectRecord(previousCatalog) || !Array.isArray(previousCatalog.entries)) {
    failures.push(failure("previous published catalog must contain an entries array."));
    return;
  }
  const currentById = new Map(
    catalog.entries
      .filter((entry) => objectRecord(entry) && nonEmptyString(entry.id))
      .map((entry) => [entry.id, entry]),
  );
  for (const previousEntry of previousCatalog.entries) {
    validatePublishedEntryRetained(previousEntry, currentById, failures);
  }
}

function validatePublishedEntryRetained(previousEntry, currentById, failures) {
  if (!objectRecord(previousEntry) || !nonEmptyString(previousEntry.id)) return;
  const currentEntry = currentById.get(previousEntry.id);
  if (currentEntry === undefined) {
    failures.push(failure(`published entry ${previousEntry.id} must remain in the catalog.`));
    return;
  }
  // `review.approvalReference` is audit-metadata now that live GitHub verification is retired;
  // a corrected reference (e.g., PR #3512's issue-comment fix for 1.0.2) is legitimate and must
  // not fail the append-only invariant, which continues to guard every load-bearing field.
  if (
    stableJson(withoutApprovalReference(currentEntry)) !==
    stableJson(withoutApprovalReference(previousEntry))
  ) {
    failures.push(failure(`published entry ${previousEntry.id} changed in place.`));
  }
}

function withoutApprovalReference(entry) {
  if (!objectRecord(entry) || !objectRecord(entry.review)) return entry;
  const rest = { ...entry.review };
  delete rest.approvalReference;
  return { ...entry, review: rest };
}

function git(root, args) {
  return spawnSync(resolveHostExecutable("git"), args, {
    cwd: root,
    encoding: "utf8",
    stdio: "pipe",
  });
}

function previousReleaseTag(root, currentVersion) {
  const current = parseStableVersion(currentVersion);
  if (current === undefined) return undefined;
  const result = git(root, ["tag", "--list", "v[0-9]*", "--sort=-version:refname"]);
  if (result.status !== 0) return undefined;
  return result.stdout
    .split(/\r?\n/u)
    .map((tag) => tag.trim())
    .find((tag) => previousStableTag(tag, current));
}

function previousStableTag(tag, current) {
  const parsed = parseStableVersion(tag);
  return parsed !== undefined && compareStableVersions(parsed, current) < 0;
}

function readPreviousPublishedCatalog(root, currentVersion, failures) {
  const tag = previousReleaseTag(root, currentVersion);
  if (tag === undefined) return undefined;
  const result = git(root, ["show", `${tag}:${releaseImpactCatalogFile}`]);
  if (result.status !== 0) return undefined;
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    failures.push(
      failure(`${tag}:${releaseImpactCatalogFile} is not valid JSON: ${error.message}`),
    );
    return undefined;
  }
}

// #3565. A release entry may not run ahead of package.json. While it could, the version bump was a
// second, purely mechanical pull request, and every release paid a second full required matrix (and
// one more chance of a transient failure) for a diff no gate can learn anything from. The pull
// request that declares a release carries its version, so its own matrix proves the tagged tree.
function entryAheadOf(entry, rootManifest, current) {
  if (!objectRecord(entry) || entry.packageName !== rootManifest.name) return false;
  if (correctionEntry(entry) || typeof entry.packageVersion !== "string") return false;
  const version = parseStableVersion(entry.packageVersion);
  return version !== undefined && compareStableVersions(version, current) > 0;
}

function validateNoEntryAhead(catalog, rootManifest, failures) {
  if (!objectRecord(rootManifest) || typeof rootManifest.version !== "string") return;
  const current = parseStableVersion(rootManifest.version);
  if (current === undefined) return;
  for (const entry of catalog.entries) {
    if (!entryAheadOf(entry, rootManifest, current)) continue;
    failures.push(
      failure(
        `entry ${String(entry.id)} describes ${entry.packageVersion}, ahead of package.json ` +
          `${rootManifest.version}. The pull request that adds a release's entry also moves the ` +
          `version: npm run set-version -- ${entry.packageVersion}`,
      ),
    );
  }
}

function validatePublicationChannel(catalog, manifest, failures) {
  const version = parseStableVersion(manifest?.version);
  if (!version || compareStableVersions(version, [1, 13, 0]) <= 0) return;
  try {
    publicationChannel(catalog.entries, manifest);
  } catch (error) {
    failures.push(failure(error.message));
  }
}

export function validateReleaseImpactCatalog(catalog, rootManifest, options = {}) {
  const failures = [];
  if (!validateCatalogShape(catalog, failures)) return { failures, ok: false };
  for (const [index, entry] of catalog.entries.entries()) {
    validateEntry(entry, index, failures);
  }
  validateDuplicates(catalog.entries, failures);
  validateCorrectionReferences(catalog.entries, failures);
  validateCurrentPackage(catalog, rootManifest, failures);
  validatePublicationChannel(catalog, rootManifest, failures);
  validateNoEntryAhead(catalog, rootManifest, failures);
  validateCatalogBundled(rootManifest, failures);
  validateAppendOnly(catalog, options.previousCatalog, failures);
  return { failures, ok: failures.length === 0 };
}

// A search waiver uses the same approval artifact as a reviewed catalog fix for a severe defect.
export function hasReviewedSearchWaiver(catalog, manifest, reference) {
  if (!validateReleaseImpactCatalog(catalog, manifest).ok) return false;
  return catalog.entries.some(
    (entry) =>
      currentPackageEntry(entry, manifest) &&
      !correctionEntry(entry) &&
      ["fixes", "critical-security"].includes(entry.releaseNoteCategory) &&
      ["high", "critical"].includes(entry.releaseNotePriority) &&
      entry.review.approvalReference === reference,
  );
}

export function validateReleaseImpactRoot(root = repoRoot, options = {}) {
  const failures = [];
  const rootManifest = readJson(root, "package.json", failures);
  const catalog = readJson(root, releaseImpactCatalogFile, failures);
  if (rootManifest === undefined || catalog === undefined) {
    return { failures, ok: false };
  }
  const previousCatalog =
    options.previousCatalog ?? readPreviousPublishedCatalog(root, rootManifest.version, failures);
  const result = validateReleaseImpactCatalog(catalog, rootManifest, { previousCatalog });
  const changelog = changelogFailures(root, rootManifest.version);
  const all = [...failures, ...result.failures, ...changelog];
  return { failures: all, ok: all.length === 0 };
}

// Also what the publisher would refuse after the tag: no entry for the version, or one it may not
// publish.
function changelogFailures(root, version) {
  const path = join(root, "CHANGELOG.md");
  const rules = existsSync(path) ? changelogRuleFailures(readFileSync(path, "utf8")) : [];
  const text = changelogReleaseText(root, version);
  return text.ok ? rules : [...rules, text.failure];
}

export function runReleaseImpactCheck(
  args,
  { root = repoRoot, spawn = spawnSync, log = console.log, reportError = console.error } = {},
) {
  const result = validateReleaseImpactRoot(root);
  if (!result.ok) {
    reportError("release-impact: FAIL");
    for (const message of result.failures) reportError(`  - ${message}`);
    return 1;
  }
  if (args.includes("--publish")) {
    const search = spawn(process.execPath, ["scripts/check-release-search-quality.mjs"], {
      cwd: root,
      stdio: "inherit",
    });
    if (search.status !== 0) {
      reportError("release-impact: FAIL - search quality has not been cleared for publication.");
      return 1;
    }
  }
  log("release-impact: PASS - current package version has reviewed update-impact metadata.");
  return 0;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = runReleaseImpactCheck(process.argv.slice(2));
}
