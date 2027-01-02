import type {
  UpdateInstallMode,
  UpdatePortableTarget,
  UpdatePreflightReport,
} from "@oscharko-dev/keiko-contracts";
import type { PortableReleaseTrustFailureReason } from "@oscharko-dev/keiko-security/portable-release-trust";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import { correlationIdOrUnknown } from "./correlation.js";
import type { ServerLogSink } from "./observability/index.js";
import type {
  ReleaseFetchFailureReason,
  PortableAssetRedirectFailureReason,
} from "./update-preflight-portable-shared.js";
import type { RegistryCheckFailure, RegistryOutcome } from "./update-preflight-registry.js";

export type PortableFetchAssetKind =
  "release-evidence" | "release-metadata" | "manifest" | "checksum";

type PortableEvidenceAssetKind = Extract<PortableFetchAssetKind, "manifest" | "checksum">;
type ReleaseTrustFailureReason = PortableReleaseTrustFailureReason | "missing";

// Registry metadata must remain a closed literal; owner tests bind this projection to the
// canonical UPDATE_PORTABLE_TARGETS vocabulary without relaxing the generator's runtime-call pin.
const PORTABLE_TARGET_FIELD_VALUES = [
  "linux-x64",
  "windows-x64",
  "macos-arm64",
  "macos-x64",
] as const satisfies readonly UpdatePortableTarget[];

const PORTABLE_ASSET_REDIRECT_REFUSED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "update.portable-asset.redirect-refused",
  category: "security",
  owner: "keiko-server",
  emitter: "update-preflight-activity.recordPortableRedirectRefusal",
  fields: {
    assetKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["manifest", "checksum"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "missing-location",
        "malformed-location",
        "unsafe-target",
        "loop",
        "limit",
        "unsafe-origin",
      ],
    },
    target: {
      type: "string",
      dataClass: "safe-platform-class",
      required: true,
      values: PORTABLE_TARGET_FIELD_VALUES,
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["portable-update-evidence"],
  proofIds: ["update.portable-asset.redirect-refused.reason"],
  releaseImpact: "patch",
});

const PORTABLE_FETCH_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "update.portable-fetch.failed",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "update-preflight-activity.recordPortableFetchFailure",
  fields: {
    assetKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["release-evidence", "release-metadata", "manifest", "checksum"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "deadline-exceeded",
        "request-aborted",
        "network-unavailable",
        "mirror-setting-invalid",
        "unexpected-failure",
      ],
    },
    target: {
      type: "string",
      dataClass: "safe-platform-class",
      required: true,
      values: PORTABLE_TARGET_FIELD_VALUES,
    },
    releaseOrigin: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["mirror"],
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["portable-update-evidence"],
  proofIds: ["update.portable-fetch.failed.reason"],
  releaseImpact: "patch",
});

const RELEASE_TRUST_VERIFY_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "update.release-trust.verify",
  category: "security",
  owner: "keiko-server",
  emitter: "update-preflight-activity.recordReleaseTrustVerification",
  fields: {
    status: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["succeeded", "failed"],
    },
    target: {
      type: "string",
      dataClass: "safe-platform-class",
      required: true,
      values: PORTABLE_TARGET_FIELD_VALUES,
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "key-untrusted",
        "metadata-expired",
        "metadata-malformed",
        "metadata-rollback",
        "signature-invalid",
        "missing",
      ],
    },
    keyId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
    metadataVersion: { type: "integer", dataClass: "count", required: false },
    catalogEntryCount: { type: "integer", dataClass: "count", required: false },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["portable-release-trust"],
  proofIds: ["update.release-trust.verify.status"],
  releaseImpact: "patch",
});

function portableFetchErrorKind(reason: ReleaseFetchFailureReason): ActivityLogErrorKind {
  switch (reason) {
    case "deadline-exceeded":
      return "timeout";
    case "request-aborted":
      return "cancelled";
    case "network-unavailable":
      return "unavailable";
    case "mirror-setting-invalid":
      return "validation-failed";
    case "unexpected-failure":
      return "internal";
  }
}

function redirectRefusalErrorKind(
  reason: PortableAssetRedirectFailureReason,
): ActivityLogErrorKind {
  switch (reason) {
    case "missing-location":
    case "malformed-location":
      return "validation-failed";
    case "unsafe-target":
    case "unsafe-origin":
      return "unsafe-target";
    case "loop":
    case "limit":
      return "conflict";
  }
}

export function recordPortableRedirectRefusal(
  sink: ServerLogSink | undefined,
  target: UpdatePortableTarget,
  assetKind: PortableEvidenceAssetKind,
  reason: PortableAssetRedirectFailureReason,
  correlationId?: string,
): void {
  sink?.write(
    activityLogEvent(
      PORTABLE_ASSET_REDIRECT_REFUSED_OPERATION,
      {
        level: "warn",
        correlationId: correlationIdOrUnknown(correlationId),
        errorKind: redirectRefusalErrorKind(reason),
      },
      { assetKind, reason, target, completeness: "complete", loss: "none" },
    ),
  );
}

export function recordPortableFetchFailure(
  sink: ServerLogSink | undefined,
  target: UpdatePortableTarget,
  assetKind: PortableFetchAssetKind,
  reason: ReleaseFetchFailureReason,
  correlationId?: string,
  releaseOrigin?: "mirror",
): void {
  sink?.write(
    activityLogEvent(
      PORTABLE_FETCH_FAILED_OPERATION,
      {
        level: "warn",
        correlationId: correlationIdOrUnknown(correlationId),
        errorKind: portableFetchErrorKind(reason),
      },
      {
        assetKind,
        reason,
        target,
        ...(releaseOrigin === undefined ? {} : { releaseOrigin }),
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

export function recordReleaseTrustFailure(
  sink: ServerLogSink | undefined,
  target: UpdatePortableTarget,
  reason: ReleaseTrustFailureReason,
  correlationId?: string,
): void {
  sink?.write(
    activityLogEvent(
      RELEASE_TRUST_VERIFY_OPERATION,
      {
        level: "warn",
        correlationId: correlationIdOrUnknown(correlationId),
        errorKind: "validation-failed",
      },
      { status: "failed", target, reason, completeness: "complete", loss: "none" },
    ),
  );
}

export function recordReleaseTrustSuccess(
  sink: ServerLogSink | undefined,
  target: UpdatePortableTarget,
  trust: {
    readonly keyId: string;
    readonly metadataVersion: number;
    readonly catalogEntryCount?: number | undefined;
  },
  correlationId?: string,
): void {
  sink?.write(
    activityLogEvent(
      RELEASE_TRUST_VERIFY_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId) },
      {
        status: "succeeded",
        target,
        keyId: trust.keyId,
        metadataVersion: trust.metadataVersion,
        ...(trust.catalogEntryCount === undefined
          ? {}
          : { catalogEntryCount: trust.catalogEntryCount }),
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

const UPDATE_INSTALL_MODE_DETECTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "update.install-mode.detected",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "update-preflight-activity.recordUpdateInstallMode",
  fields: {
    source: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["preflight", "session-status"],
    },
    status: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["supported", "unsupported"],
    },
    installKind: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "package-manager",
        "portable-managed",
        "portable-bootstrap",
        "portable-setup-failed",
        "portable-it-managed",
      ],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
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
      ],
    },
    target: {
      type: "string",
      dataClass: "safe-platform-class",
      required: false,
      values: PORTABLE_TARGET_FIELD_VALUES,
    },
    durationMs: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["update-runtime"],
  proofIds: ["update.install-mode.detected.body-free"],
  releaseImpact: "patch",
});

export function recordUpdateInstallMode(
  sink: ServerLogSink | undefined,
  mode: UpdateInstallMode,
  source: "preflight" | "session-status",
  durationMs: number,
  correlationId?: string,
): void {
  sink?.write(
    activityLogEvent(
      UPDATE_INSTALL_MODE_DETECTED_OPERATION,
      { level: "info", correlationId: correlationIdOrUnknown(correlationId) },
      {
        source,
        status: mode.status,
        ...(mode.installKind === undefined ? {} : { installKind: mode.installKind }),
        ...(mode.reason === undefined ? {} : { reason: mode.reason }),
        ...(mode.portable === undefined ? {} : { target: mode.portable.target }),
        durationMs,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

const UPDATE_REGISTRY_CHECKED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "update.registry.checked",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "update-preflight-activity.recordRegistryCheck",
  fields: {
    status: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["ok", "unavailable", "malformed"],
    },
    failure: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "deadline-exceeded",
        "request-aborted",
        "network-unavailable",
        "unexpected-failure",
        "registry-config-refused",
        "egress-refused",
        "http-status",
        "size-exceeded",
        "json-invalid",
        "malformed-version",
      ],
    },
    // Which registry the check read (#4877): npm's public default, the one the person's or the
    // administrator's npm configuration names for Keiko's scope, or none because that one was refused.
    registrySource: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["default", "configured", "refused"],
    },
    httpStatus: { type: "integer", dataClass: "count", required: false },
    // Which calm notice the person is shown (#4931).
    sourceCause: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "login-missing",
        "login-rejected",
        "access-denied",
        "unreachable",
        "rate-limited",
        "proxy-blocked",
        "proxy-auth-required",

        "certificate-unknown",
        "certificate-invalid",
        "login-unusable",
      ],
    },
    updateAvailable: { type: "boolean", dataClass: "closed-enum", required: true },
    proxyConfigured: { type: "boolean", dataClass: "closed-enum", required: false },
    customCaConfigured: { type: "boolean", dataClass: "closed-enum", required: false },
    durationMs: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["update-runtime"],
  proofIds: ["update.registry.checked.failure"],
  releaseImpact: "patch",
});

// Every registry failure's error kind; a fetch failure keeps the kind its portable read has.
const REGISTRY_ERROR_KIND: Readonly<Record<RegistryCheckFailure, ActivityLogErrorKind>> = {
  "deadline-exceeded": portableFetchErrorKind("deadline-exceeded"),
  "request-aborted": portableFetchErrorKind("request-aborted"),
  "network-unavailable": portableFetchErrorKind("network-unavailable"),
  "unexpected-failure": portableFetchErrorKind("unexpected-failure"),
  "http-status": "unavailable",
  "egress-refused": "unavailable",
  "registry-config-refused": "validation-failed",
  "size-exceeded": "validation-failed",
  "json-invalid": "validation-failed",
  "malformed-version": "validation-failed",
};

function registryErrorKind(failure: RegistryCheckFailure): ActivityLogErrorKind {
  return REGISTRY_ERROR_KIND[failure];
}

/** One line per package-manager registry check, so an unusable registry names its cause (#3904). */
export function recordRegistryCheck(
  sink: ServerLogSink | undefined,
  registry: RegistryOutcome,
  updateAvailable: boolean,
  durationMs: number,
  correlationId?: string,
): void {
  const failure = registry.failure;
  sink?.write(
    activityLogEvent(
      UPDATE_REGISTRY_CHECKED_OPERATION,
      failure === undefined
        ? { level: "info", correlationId: correlationIdOrUnknown(correlationId) }
        : {
            level: "warn",
            correlationId: correlationIdOrUnknown(correlationId),
            errorKind: registryErrorKind(failure),
          },
      {
        status: registry.status,
        ...(failure === undefined ? {} : { failure }),
        ...(registry.source === undefined ? {} : { registrySource: registry.source }),
        ...(registry.httpStatus === undefined ? {} : { httpStatus: registry.httpStatus }),
        ...(registry.sourceCause === undefined ? {} : { sourceCause: registry.sourceCause }),
        ...(registry.proxyConfigured === undefined
          ? {}
          : { proxyConfigured: registry.proxyConfigured }),
        ...(registry.customCaConfigured === undefined
          ? {}
          : { customCaConfigured: registry.customCaConfigured }),
        updateAvailable,
        durationMs,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

const UPDATE_RELEASE_NOTES_PROJECTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "update.release-notes.projected",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "update-preflight-activity.recordReleaseNotesProjection",
  fields: {
    source: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["github-release", "bundled-catalog"],
    },
    noteCount: { type: "integer", dataClass: "count", required: true },
    sectionCount: { type: "integer", dataClass: "count", required: true },
    truncated: { type: "boolean", dataClass: "closed-enum", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["update-runtime"],
  proofIds: ["update.release-notes.projected.body-free"],
  releaseImpact: "patch",
});

export function recordReleaseNotesProjection(
  sink: ServerLogSink | undefined,
  report: Pick<UpdatePreflightReport, "release" | "patchNotes">,
  correlationId?: string,
): void {
  const { release } = report;
  if (release === undefined) return;
  sink?.write(
    activityLogEvent(
      UPDATE_RELEASE_NOTES_PROJECTED_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId) },
      {
        source: release.source,
        noteCount: release.notes.length,
        sectionCount: release.noteSections?.length ?? 0,
        truncated: report.patchNotes?.truncated === true,
      },
    ),
  );
}
