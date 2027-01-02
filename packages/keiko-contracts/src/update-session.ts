// Governed update execution contract (Issue #1693). This module is pure wire vocabulary and
// boundary validation only: no filesystem, no process execution, no clock, and no runtime imports.
import type { PackageSourceCause } from "./package-source-notice.js";

export const UPDATE_SESSION_SCHEMA_VERSION = "1" as const;

export type UpdateInstallPackageManager = "npm" | "yarn";

export const UPDATE_INSTALL_PACKAGE_MANAGERS: readonly UpdateInstallPackageManager[] =
  Object.freeze(["npm", "yarn"] as const satisfies readonly UpdateInstallPackageManager[]);

export type UpdatePortableTarget = "linux-x64" | "windows-x64" | "macos-arm64" | "macos-x64";

export const UPDATE_PORTABLE_TARGETS: readonly UpdatePortableTarget[] = Object.freeze([
  "linux-x64",
  "windows-x64",
  "macos-arm64",
  "macos-x64",
] as const satisfies readonly UpdatePortableTarget[]);

export const UPDATE_PORTABLE_TARGET_ASSET_NAMES: Readonly<Record<UpdatePortableTarget, string>> =
  Object.freeze({
    "linux-x64": "keiko-linux-x64.zip",
    "windows-x64": "keiko-windows-x64.zip",
    "macos-arm64": "keiko-macos-arm64.zip",
    "macos-x64": "keiko-macos-x64.zip",
  } as const satisfies Readonly<Record<UpdatePortableTarget, string>>);

export type UpdateInstallModeKind =
  | "package-manager"
  | "portable-managed"
  | "portable-bootstrap"
  | "portable-setup-failed"
  | "portable-it-managed";

export const UPDATE_INSTALL_MODE_KINDS: readonly UpdateInstallModeKind[] = Object.freeze([
  "package-manager",
  "portable-managed",
  "portable-bootstrap",
  "portable-setup-failed",
  "portable-it-managed",
] as const satisfies readonly UpdateInstallModeKind[]);

export type UpdateInstallModeStatus = "supported" | "unsupported";

export const UPDATE_INSTALL_MODE_STATUSES: readonly UpdateInstallModeStatus[] = Object.freeze([
  "supported",
  "unsupported",
] as const satisfies readonly UpdateInstallModeStatus[]);

export type UpdateRecommendedAction =
  | "package-manager-maintenance"
  | "portable-managed-update"
  | "portable-bootstrap-setup"
  | "manual-download";

export const UPDATE_RECOMMENDED_ACTIONS: readonly UpdateRecommendedAction[] = Object.freeze([
  "package-manager-maintenance",
  "portable-managed-update",
  "portable-bootstrap-setup",
  "manual-download",
] as const satisfies readonly UpdateRecommendedAction[]);

export type UpdatePortableInstallStatus = "managed" | "bootstrap" | "setup-failed" | "it-managed";

export const UPDATE_PORTABLE_INSTALL_STATUSES: readonly UpdatePortableInstallStatus[] =
  Object.freeze([
    "managed",
    "bootstrap",
    "setup-failed",
    "it-managed",
  ] as const satisfies readonly UpdatePortableInstallStatus[]);

export type UpdatePortableManagedRootKind =
  "default" | "home-relative" | "absolute-local" | "unknown";

export interface UpdatePortableInstallSummary {
  readonly status: UpdatePortableInstallStatus;
  readonly target: UpdatePortableTarget;
  readonly updateEligible: boolean;
  readonly packageVersion?: string | undefined;
  readonly stable?: boolean | undefined;
  readonly managedRootKind?: UpdatePortableManagedRootKind | undefined;
  readonly setupManifestSha256?: string | undefined;
  readonly installRootIdentitySha256?: string | undefined;
  readonly launcherIdentitySha256?: string | undefined;
  readonly failureReason?: string | undefined;
}

export type UpdatePortableAssetVerificationStatus = "pending" | "verified" | "failed";

export const UPDATE_PORTABLE_ASSET_VERIFICATION_STATUSES: readonly UpdatePortableAssetVerificationStatus[] =
  Object.freeze([
    "pending",
    "verified",
    "failed",
  ] as const satisfies readonly UpdatePortableAssetVerificationStatus[]);

export interface UpdatePortableAssetSummary {
  readonly target: UpdatePortableTarget;
  readonly fileName: string;
  readonly packageVersion: string;
  readonly sha256?: string | undefined;
  readonly sizeBytes?: number | undefined;
  readonly verificationStatus?: UpdatePortableAssetVerificationStatus | undefined;
}

export const UPDATE_PORTABLE_SIDECAR_VERIFICATION_STATUSES = ["verified", "failed"] as const;

export type UpdatePortableSidecarVerificationStatus =
  (typeof UPDATE_PORTABLE_SIDECAR_VERIFICATION_STATUSES)[number];

export const UPDATE_PORTABLE_SIDECAR_FAILURE_CODES = [
  "sidecar-metadata-malformed",
  "sidecar-missing-required",
  "sidecar-platform-mismatch",
  "sidecar-payload-outside-root",
  "sidecar-payload-missing",
  "sidecar-digest-mismatch",
  "sidecar-license-evidence-incomplete",
  "sidecar-sbom-evidence-incomplete",
  "sidecar-signing-unverified",
  "sidecar-release-impact-binding-mismatch",
] as const;

export type UpdatePortableSidecarFailureCode =
  (typeof UPDATE_PORTABLE_SIDECAR_FAILURE_CODES)[number];

export interface UpdatePortableSidecarSummary {
  readonly name: string;
  readonly kind: string;
  readonly upstreamName: string;
  readonly upstreamVersion: string;
  readonly adapterName: string;
  readonly adapterVersion: string;
  readonly protocolVersion: string;
  readonly platformTarget: UpdatePortableTarget;
  readonly payloadSha256: string;
  readonly payloadSha256Prefix: string;
  readonly sizeBytes: number;
  readonly status: UpdatePortableSidecarVerificationStatus;
  readonly failureCode?: UpdatePortableSidecarFailureCode | undefined;
}

export type UpdatePortableStagingStatus = "pending" | "staged" | "failed";

export const UPDATE_PORTABLE_STAGING_STATUSES: readonly UpdatePortableStagingStatus[] =
  Object.freeze([
    "pending",
    "staged",
    "failed",
  ] as const satisfies readonly UpdatePortableStagingStatus[]);

export interface UpdatePortableStagingSummary {
  readonly stageId: string;
  readonly status: UpdatePortableStagingStatus;
  readonly target: UpdatePortableTarget;
  readonly packageVersion: string;
  readonly assetName: string;
  readonly assetId: number;
  readonly releaseId: number;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly manifestSha256: string;
  readonly sidecarRuntimes?: readonly UpdatePortableSidecarSummary[] | undefined;
}

export type UpdatePortableActivationStatus = "pending" | "activated" | "failed";

export const UPDATE_PORTABLE_ACTIVATION_STATUSES: readonly UpdatePortableActivationStatus[] =
  Object.freeze([
    "pending",
    "activated",
    "failed",
  ] as const satisfies readonly UpdatePortableActivationStatus[]);

export interface UpdatePortableActivationSummary {
  readonly activationId: string;
  readonly status: UpdatePortableActivationStatus;
  readonly stageId: string;
  readonly target: UpdatePortableTarget;
  readonly packageVersion: string;
  readonly registrationRefreshed: boolean;
  readonly shortcutRefreshed: boolean;
  readonly relaunchRequested: boolean;
  readonly versionVerified: boolean;
}

export type UpdateUnsupportedReason =
  | "unknown-path"
  | "local-checkout"
  | "local-install"
  | "linked-package"
  | "transient-runner"
  | "launcher-drift"
  | "package-manager-ambiguous"
  | "package-manager-unsupported"
  | "manifest-unavailable"
  | "portable-bootstrap"
  | "portable-update-unavailable"
  | "portable-setup-failed"
  | "portable-it-managed"
  | "portable-registration-invalid"
  | "portable-volume-not-local"
  | "portable-volume-unverified"
  | "portable-non-stable"
  | "portable-target-unpublished";

export const UPDATE_UNSUPPORTED_REASONS: readonly UpdateUnsupportedReason[] = Object.freeze([
  "unknown-path",
  "local-checkout",
  "local-install",
  "linked-package",
  "transient-runner",
  "launcher-drift",
  "package-manager-ambiguous",
  "package-manager-unsupported",
  "manifest-unavailable",
  "portable-bootstrap",
  "portable-update-unavailable",
  "portable-setup-failed",
  "portable-it-managed",
  "portable-registration-invalid",
  "portable-volume-not-local",
  "portable-volume-unverified",
  "portable-non-stable",
  "portable-target-unpublished",
] as const satisfies readonly UpdateUnsupportedReason[]);

// Portable targets Keiko still recognizes on an installed copy but no longer publishes (#4851). Such
// an install gets an explicit manual-download answer instead of a release lookup that cannot find
// its archive.
export const UPDATE_UNPUBLISHED_PORTABLE_TARGETS: readonly UpdatePortableTarget[] = Object.freeze([
  "linux-x64",
] as const satisfies readonly UpdatePortableTarget[]);

export type UpdatePolicySource = "default" | "environment";

export interface UpdateMutationPolicy {
  readonly enabled: boolean;
  readonly source: UpdatePolicySource;
  readonly reason?: string | undefined;
}

export interface UpdateCommandPreview {
  readonly executable: UpdateInstallPackageManager;
  readonly args: readonly string[];
  readonly label: string;
}

export interface UpdateRestartCommandPreview {
  readonly executable: "keiko";
  readonly args: readonly string[];
  readonly label: string;
}

export interface UpdateInstallMode {
  readonly schemaVersion: typeof UPDATE_SESSION_SCHEMA_VERSION;
  readonly status: UpdateInstallModeStatus;
  readonly packageName: string;
  readonly installKind?: UpdateInstallModeKind | undefined;
  readonly packageManager?: UpdateInstallPackageManager | undefined;
  readonly installRoot?: string | undefined;
  readonly portable?: UpdatePortableInstallSummary | undefined;
  readonly asset?: UpdatePortableAssetSummary | undefined;
  readonly recommendedAction?: UpdateRecommendedAction | undefined;
  readonly reason?: UpdateUnsupportedReason | undefined;
  readonly manualInstructions?: string | undefined;
  readonly commandPreview?: UpdateCommandPreview | undefined;
}

export type UpdateSessionPhase =
  "preparing" | "running" | "restart-required" | "succeeded" | "failed" | "cancelled";

export const UPDATE_SESSION_PHASES: readonly UpdateSessionPhase[] = Object.freeze([
  "preparing",
  "running",
  "restart-required",
  "succeeded",
  "failed",
  "cancelled",
] as const satisfies readonly UpdateSessionPhase[]);

export const UPDATE_LIFECYCLE_PHASES = [
  "confirmed",
  "preparing",
  "downloading",
  "verifying",
  "staging",
  "handoff-pending",
  "activating",
  "verifying-relaunch",
  "cleanup-pending",
  "remediation-required",
  "succeeded",
  "failed",
  "cancelled",
  "recovery-required",
] as const;

export type UpdateLifecyclePhase = (typeof UPDATE_LIFECYCLE_PHASES)[number];

export const UPDATE_CANCELLATION_CUTOFFS = [
  "not-reached",
  "mutation-started",
  "handoff-committed",
] as const;

export type UpdateCancellationCutoff = (typeof UPDATE_CANCELLATION_CUTOFFS)[number];

export interface UpdateLifecycleProgress {
  readonly completedBytes: number;
  readonly totalBytes?: number | undefined;
}

export interface UpdateLifecycleState {
  readonly phase: UpdateLifecyclePhase;
  readonly progress: UpdateLifecycleProgress;
  readonly cancellationCutoff: UpdateCancellationCutoff;
}

export type UpdateSessionFailureReason =
  | "none"
  | "policy-disabled"
  | "unsupported-install-mode"
  | "command-denied"
  | "spawn-error"
  | "non-zero-exit"
  | "timed-out"
  | "cancelled"
  | "portable-preflight-ineligible"
  | "portable-download-failed"
  | "portable-verification-failed"
  | "portable-sidecar-verification-failed"
  | "portable-staging-failed"
  | "portable-activation-failed"
  | "portable-relaunch-failed"
  | "portable-version-verification-failed"
  | "restart-version-mismatch"
  | "package-verification-failed"
  | "package-preparation-failed"
  | "package-update-elsewhere"
  | "package-activation-failed"
  | "package-files-in-use"
  | "package-replaced-meanwhile";

export const UPDATE_SESSION_FAILURE_REASONS: readonly UpdateSessionFailureReason[] = Object.freeze([
  "none",
  "policy-disabled",
  "unsupported-install-mode",
  "command-denied",
  "spawn-error",
  "non-zero-exit",
  "timed-out",
  "cancelled",
  "portable-preflight-ineligible",
  "portable-download-failed",
  "portable-verification-failed",
  "portable-sidecar-verification-failed",
  "portable-staging-failed",
  "portable-activation-failed",
  "portable-relaunch-failed",
  "portable-version-verification-failed",
  "restart-version-mismatch",
  "package-verification-failed",
  "package-preparation-failed",
  "package-update-elsewhere",
  "package-activation-failed",
  "package-files-in-use",
  "package-replaced-meanwhile",
] as const satisfies readonly UpdateSessionFailureReason[]);

export interface UpdateSessionLogPreview {
  readonly collapsed: true;
  readonly stdoutPreview: string;
  readonly stderrPreview: string;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly truncated: boolean;
}

export interface UpdateSession {
  readonly schemaVersion: typeof UPDATE_SESSION_SCHEMA_VERSION;
  readonly sessionId: string;
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly correlationId: string;
  readonly packageName: string;
  readonly targetVersion: string;
  readonly phase: UpdateSessionPhase;
  readonly lifecycle: UpdateLifecycleState;
  readonly failureReason: UpdateSessionFailureReason;
  readonly releaseFailure?:
    | {
        readonly releaseSource: "github" | "mirror";
        readonly packageSourceCause: PackageSourceCause;
        readonly packageSourceHttpStatus?: number;
      }
    | undefined;
  readonly packageManager?: UpdateInstallPackageManager | undefined;
  readonly installRoot?: string | undefined;
  readonly commandPreview?: UpdateCommandPreview | undefined;
  readonly restartCommandPreview?: UpdateRestartCommandPreview | undefined;
  readonly portableStage?: UpdatePortableStagingSummary | undefined;
  readonly portableActivation?: UpdatePortableActivationSummary | undefined;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly cancelable: boolean;
  readonly retryable: boolean;
  readonly restartRequired: boolean;
  readonly message: string;
  readonly logs?: UpdateSessionLogPreview | undefined;
}

export interface UpdateSessionStatus {
  readonly schemaVersion: typeof UPDATE_SESSION_SCHEMA_VERSION;
  readonly installMode: UpdateInstallMode;
  readonly policy: UpdateMutationPolicy;
  readonly persistence?:
    "ready" | "missing" | "migrated" | "corrupt" | "incompatible" | "unwritable";
  readonly activeSession?: UpdateSession | undefined;
  readonly lastSession?: UpdateSession | undefined;
}

export interface UpdateSessionStartRequest {
  readonly candidateId: string;
  readonly confirmationDigest: string;
  readonly executionToken: string;
  readonly requestId?: string | undefined;
}

export interface UpdateRestartVerificationRequest {
  readonly targetVersion?: string | undefined;
}

export interface UpdateSessionStartRequestParseOk {
  readonly ok: true;
  readonly value: UpdateSessionStartRequest;
}

export interface UpdateSessionStartRequestParseFail {
  readonly ok: false;
  readonly errors: readonly string[];
}

export type UpdateSessionStartRequestParse =
  UpdateSessionStartRequestParseOk | UpdateSessionStartRequestParseFail;

export interface UpdateRestartVerificationRequestParseOk {
  readonly ok: true;
  readonly value: UpdateRestartVerificationRequest;
}

export interface UpdateRestartVerificationRequestParseFail {
  readonly ok: false;
  readonly errors: readonly string[];
}

export type UpdateRestartVerificationRequestParse =
  UpdateRestartVerificationRequestParseOk | UpdateRestartVerificationRequestParseFail;

const TARGET_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]+$/u;
const MAX_TARGET_VERSION_LENGTH = 64;
const MAX_REQUEST_ID_LENGTH = 128;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/u;
const CANDIDATE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Exported: update-remediation.ts carried a byte-identical copy of this predicate and both
// constants. Two copies of a version-shape rule drift silently — each side keeps validating, just
// against a different definition of "a valid target version". update-session.ts is the leaf of the
// two, so it owns the rule.
export function validTargetVersion(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_TARGET_VERSION_LENGTH &&
    TARGET_VERSION_PATTERN.test(value)
  );
}

function validRequestId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_REQUEST_ID_LENGTH &&
    REQUEST_ID_PATTERN.test(value)
  );
}

function parsedRequiredToken(
  input: Record<string, unknown>,
  key: "candidateId" | "confirmationDigest" | "executionToken",
  pattern: RegExp,
  error: string,
  errors: string[],
): string | undefined {
  const value = input[key];
  if (typeof value === "string" && pattern.test(value)) return value;
  errors.push(error);
  return undefined;
}

function unsupportedStartFields(input: Record<string, unknown>): string[] {
  const allowed = new Set(["candidateId", "confirmationDigest", "executionToken", "requestId"]);
  return Object.keys(input)
    .filter((key) => !allowed.has(key))
    .map((key) => `request contains unsupported field: ${key}`);
}

export function parseUpdateSessionStartRequest(input: unknown): UpdateSessionStartRequestParse {
  if (!isRecord(input)) {
    return { ok: false, errors: ["request must be an object"] };
  }
  const errors = unsupportedStartFields(input);
  const requestId = validRequestId(input.requestId) ? input.requestId : undefined;
  const candidateId = parsedRequiredToken(
    input,
    "candidateId",
    CANDIDATE_ID_PATTERN,
    "candidateId must be a bounded token",
    errors,
  );
  const confirmationDigest = parsedRequiredToken(
    input,
    "confirmationDigest",
    SHA256_PATTERN,
    "confirmationDigest must be a SHA-256 digest",
    errors,
  );
  const executionToken = parsedRequiredToken(
    input,
    "executionToken",
    TOKEN_PATTERN,
    "executionToken must be a 256-bit token",
    errors,
  );
  if (input.requestId !== undefined && requestId === undefined) {
    errors.push(`requestId must be a token of 1-${String(MAX_REQUEST_ID_LENGTH)} characters`);
  }
  if (
    errors.length > 0 ||
    candidateId === undefined ||
    confirmationDigest === undefined ||
    executionToken === undefined
  ) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: {
      candidateId,
      confirmationDigest,
      executionToken,
      ...(requestId === undefined ? {} : { requestId }),
    },
  };
}

export function parseUpdateRestartVerificationRequest(
  input: unknown,
): UpdateRestartVerificationRequestParse {
  if (!isRecord(input)) {
    return { ok: false, errors: ["request must be an object"] };
  }
  if (input.targetVersion !== undefined && !validTargetVersion(input.targetVersion)) {
    return { ok: false, errors: ["targetVersion must be a stable semver version"] };
  }
  return {
    ok: true,
    value: input.targetVersion === undefined ? {} : { targetVersion: input.targetVersion },
  };
}
