import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { correlationIdOrUnknown } from "./correlation.js";
import type { ServerLogSink } from "./observability/index.js";
import type { PackageActivationResult } from "./update-package-activator.js";

/** The body-free record of an npm update's three steps (ADR-0099, npm updates): review, stage, activation. */

const STEP_RESULT_FIELDS = {
  targetVersion: { type: "string", dataClass: "safe-version", required: true, maxLength: 64 },
  durationMs: { type: "integer", dataClass: "duration", required: true },
  completeness: { type: "string", dataClass: "completeness-state", required: true },
  loss: { type: "string", dataClass: "loss-state", required: true },
} as const;

const SESSION_STEP_FIELDS = {
  ...STEP_RESULT_FIELDS,
  sessionId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 256 },
} as const;

const UPDATE_PACKAGE_REVIEW_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "update.package.review",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "update-package-activity.recordPackageReview",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["reviewed", "refused"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "none",
        "sign-in",
        "not-found",
        "checksum",
        "network",
        "disk-full",
        "permission",
        "unavailable",
        "timed-out",
        "cancelled",
        "other",
        "folder-not-writable",
        "disk-space-low",
        "package-malformed",
        "package-mismatch",
        "impact-missing",
      ],
    },
    packageBytes: { type: "integer", dataClass: "count", required: false },
    ...STEP_RESULT_FIELDS,
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["update-package"],
  proofIds: ["update.package.review.outcome"],
  releaseImpact: "patch",
});

const UPDATE_PACKAGE_STAGE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "update.package.stage",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "update-package-activity.recordPackageStage",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["staged", "discarded"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "none",
        "npm-failed",
        "cancelled",
        "version-mismatch",
        "impact-mismatch",
        "runtime-missing",
        "write-failed",
        "in-progress-elsewhere",
        "sign-in",
        "npm-configuration",
      ],
    },
    ...SESSION_STEP_FIELDS,
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["update-package"],
  proofIds: ["update.package.stage.outcome"],
  releaseImpact: "patch",
});

const UPDATE_PACKAGE_ACTIVATION_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "update.package.activation",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "update-package-activity.recordPackageActivation",
  fields: {
    fromVersion: { type: "string", dataClass: "safe-version", required: true, maxLength: 64 },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["activated", "not-activated", "rolled-back", "kept-after-failed-start"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "none",
        "stage-missing",
        "installation-changed",
        "files-in-use",
        "switch-failed",
        "start-failed",
        "stores-migrated",
        "stop-failed",
      ],
    },
    failureCode: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "EBUSY",
        "EPERM",
        "EACCES",
        "ENOTEMPTY",
        "EEXIST",
        "ENOENT",
        "ENOSPC",
        "EROFS",
        "EXDEV",
        "EIO",
        "other",
      ],
    },
    ...SESSION_STEP_FIELDS,
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["update-package"],
  proofIds: ["update.package.activation.outcome"],
  releaseImpact: "patch",
});

export type PackageReviewReason =
  | "none"
  | "sign-in"
  | "not-found"
  | "checksum"
  | "network"
  | "disk-full"
  | "permission"
  | "unavailable"
  | "timed-out"
  | "cancelled"
  | "other"
  | "folder-not-writable"
  | "disk-space-low"
  | "package-malformed"
  | "package-mismatch"
  | "impact-missing";

export type PackageStageReason =
  | "none"
  | "npm-failed"
  | "cancelled"
  | "version-mismatch"
  | "impact-mismatch"
  | "runtime-missing"
  | "write-failed"
  | "in-progress-elsewhere"
  | "sign-in"
  | "npm-configuration";

const REVIEW_ERROR_KIND: Readonly<Record<PackageReviewReason, ActivityLogErrorKind | undefined>> = {
  none: undefined,
  "sign-in": "authority-denied",
  "not-found": "unavailable",
  checksum: "validation-failed",
  network: "unavailable",
  "disk-full": "write-failed",
  permission: "permission-denied",
  unavailable: "unavailable",
  "timed-out": "timeout",
  cancelled: "cancelled",
  other: "internal",
  "folder-not-writable": "permission-denied",
  "disk-space-low": "write-failed",
  "package-malformed": "validation-failed",
  "package-mismatch": "validation-failed",
  "impact-missing": "validation-failed",
};

const STAGE_ERROR_KIND: Readonly<Record<PackageStageReason, ActivityLogErrorKind | undefined>> = {
  none: undefined,
  "npm-failed": "unavailable",
  cancelled: "cancelled",
  "version-mismatch": "validation-failed",
  "impact-mismatch": "validation-failed",
  "runtime-missing": "validation-failed",
  "write-failed": "write-failed",
  "in-progress-elsewhere": "conflict",
  "sign-in": "authority-denied",
  "npm-configuration": "validation-failed",
};

const COMPLETE = { completeness: "complete", loss: "none" } as const;

function errorEnvelope(errorKind: ActivityLogErrorKind | undefined): {
  readonly errorKind?: ActivityLogErrorKind;
} {
  return errorKind === undefined ? {} : { errorKind };
}

export function recordPackageReview(
  log: ServerLogSink | undefined,
  input: {
    readonly correlationId: string | undefined;
    readonly targetVersion: string;
    readonly reason: PackageReviewReason;
    readonly packageBytes?: number | undefined;
    readonly durationMs: number;
  },
): void {
  log?.write(
    activityLogEvent(
      UPDATE_PACKAGE_REVIEW_OPERATION,
      {
        correlationId: correlationIdOrUnknown(input.correlationId),
        ...errorEnvelope(REVIEW_ERROR_KIND[input.reason]),
      },
      {
        targetVersion: input.targetVersion,
        outcome: input.reason === "none" ? "reviewed" : "refused",
        reason: input.reason,
        ...(input.packageBytes === undefined ? {} : { packageBytes: input.packageBytes }),
        durationMs: input.durationMs,
        ...COMPLETE,
      },
    ),
  );
}

export function recordPackageStage(
  log: ServerLogSink | undefined,
  input: {
    readonly correlationId: string;
    readonly sessionId: string;
    readonly targetVersion: string;
    readonly reason: PackageStageReason;
    readonly durationMs: number;
  },
): void {
  log?.write(
    activityLogEvent(
      UPDATE_PACKAGE_STAGE_OPERATION,
      {
        correlationId: correlationIdOrUnknown(input.correlationId),
        ...errorEnvelope(STAGE_ERROR_KIND[input.reason]),
      },
      {
        sessionId: input.sessionId,
        targetVersion: input.targetVersion,
        outcome: input.reason === "none" ? "staged" : "discarded",
        reason: input.reason,
        durationMs: input.durationMs,
        ...COMPLETE,
      },
    ),
  );
}

export function recordPackageActivation(
  log: ServerLogSink | undefined,
  result: PackageActivationResult,
): void {
  log?.write(
    activityLogEvent(
      UPDATE_PACKAGE_ACTIVATION_OPERATION,
      {
        correlationId: correlationIdOrUnknown(result.correlationId),
        ...errorEnvelope(result.outcome === "activated" ? undefined : "unavailable"),
      },
      {
        sessionId: result.sessionId,
        fromVersion: result.fromVersion,
        targetVersion: result.targetVersion,
        outcome: result.outcome,
        reason: result.reason,
        ...(result.failureCode === undefined ? {} : { failureCode: result.failureCode }),
        durationMs: result.durationMs,
        ...COMPLETE,
      },
    ),
  );
}
