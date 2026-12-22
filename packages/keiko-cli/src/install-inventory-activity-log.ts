// The one Activity Log line `keiko doctor` leaves (#3618): counts per kind and status, the number of
// skipped sources, shadowed PATH installs and unreadable places, and the distinct reason codes, read
// steps and closed error kinds. Never an install's
// location or version, a user name or a PATH entry: the terminal shows those, the log does not.
//
// The line goes through the CLI's own log helper (`cliActivityLogSink`) and only when the runtime
// state folder already exists, so a `keiko doctor` run never creates `.keiko`. The caller prints its
// whole report and fixes its exit code first; a log that cannot be loaded never hides the report.

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolveRuntimeStateDir } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogEventEnvelope,
  type ActivityLogFields,
  type RegisteredActivityLogEvent,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type {
  InstallInventory,
  InstallInventoryKind,
  InstallInventoryStatus,
} from "./install-inventory.js";
import { installReadFailureKindOf } from "./install-inventory-failures.js";

export const DOCTOR_INVENTORY_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "cli.doctor.inventory",
  category: "diagnostic",
  owner: "keiko-cli",
  emitter: "install-inventory-activity-log.doctorInventoryActivityLogEvent",
  fields: {
    entryCount: { type: "integer", dataClass: "count", required: true },
    runningEntryCount: { type: "integer", dataClass: "count", required: true },
    projectBuildCount: { type: "integer", dataClass: "count", required: true },
    projectPackageCount: { type: "integer", dataClass: "count", required: true },
    pathShimCount: { type: "integer", dataClass: "count", required: true },
    portableRegistrationCount: { type: "integer", dataClass: "count", required: true },
    launcherRecordCount: { type: "integer", dataClass: "count", required: true },
    currentCount: { type: "integer", dataClass: "count", required: true },
    staleCount: { type: "integer", dataClass: "count", required: true },
    unsupportedCount: { type: "integer", dataClass: "count", required: true },
    ambiguousCount: { type: "integer", dataClass: "count", required: true },
    repairRequiredCount: { type: "integer", dataClass: "count", required: true },
    shadowedCount: { type: "integer", dataClass: "count", required: true },
    skippedCount: { type: "integer", dataClass: "count", required: true },
    readFailureCount: { type: "integer", dataClass: "count", required: true },
    reasons: {
      type: "string-array",
      dataClass: "closed-enum",
      required: true,
      values: [
        "newest-found",
        "older-than-newest",
        "version-unreadable",
        "layout-unrecognized",
        "portable-attestation-unavailable",
        "portable-registration-unreadable",
        "package-name-mismatch",
        "node-engine-mismatch",
        "platform-mismatch",
        "package-json-damaged",
        "install-incomplete",
        "portable-registration-damaged",
        "portable-setup-failed",
        "portable-root-unattested",
        "launcher-state-damaged",
        "launcher-target-missing",
        "launcher-target-modified",
      ],
      maxItems: 17,
    },
    skipReasons: {
      type: "string-array",
      dataClass: "closed-enum",
      required: true,
      values: [
        "running-entry-unavailable",
        "state-dir-absent",
        "path-unset",
        "path-entry-missing",
        "path-entry-relative",
        "path-entry-unexpanded",
        "path-entries-truncated",
      ],
      maxItems: 7,
    },
    readFailureSteps: {
      type: "string-array",
      dataClass: "closed-enum",
      required: true,
      values: [
        "package-manifest",
        "real-path",
        "folder-stat",
        "portable-attestation",
        "portable-registration",
        "launcher-shortcut",
        "launcher-state",
      ],
      maxItems: 7,
    },
    readFailureKinds: {
      type: "string-array",
      dataClass: "closed-enum",
      required: true,
      values: ["permission-denied", "unavailable", "validation-failed", "timeout", "read-failed"],
      maxItems: 5,
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["cli-doctor-inventory"],
  proofIds: ["cli.doctor.inventory.counts-only"],
  releaseImpact: "minor",
});

type DoctorInventoryFields = ActivityLogFields<typeof DOCTOR_INVENTORY_OPERATION>;

export type DoctorInventoryActivityLogEvent = RegisteredActivityLogEvent<
  typeof DOCTOR_INVENTORY_OPERATION
> &
  ActivityLogEventEnvelope & { readonly extra: DoctorInventoryFields };

export interface DoctorInventoryLogSink {
  readonly write: (event: DoctorInventoryActivityLogEvent) => void;
}

function countWhere<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  return items.filter(predicate).length;
}

function distinct<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

export function doctorInventoryActivityLogEvent(
  inventory: InstallInventory,
  correlationId: string,
): DoctorInventoryActivityLogEvent {
  const { entries, skipped, readFailures } = inventory;
  const ofKind = (kind: InstallInventoryKind): number =>
    countWhere(entries, (entry) => entry.kind === kind);
  const ofStatus = (status: InstallInventoryStatus): number =>
    countWhere(entries, (entry) => entry.status === status);
  return activityLogEvent(
    DOCTOR_INVENTORY_OPERATION,
    { level: "info", correlationId },
    {
      entryCount: entries.length,
      runningEntryCount: ofKind("running-entry"),
      projectBuildCount: ofKind("project-build"),
      projectPackageCount: ofKind("project-package"),
      pathShimCount: ofKind("path-shim"),
      portableRegistrationCount: ofKind("portable-registration"),
      launcherRecordCount: ofKind("launcher-record"),
      currentCount: ofStatus("current"),
      staleCount: ofStatus("stale"),
      unsupportedCount: ofStatus("unsupported"),
      ambiguousCount: ofStatus("ambiguous"),
      repairRequiredCount: ofStatus("repair-required"),
      shadowedCount: countWhere(entries, (entry) => entry.pathRole === "shadowed"),
      skippedCount: skipped.length,
      readFailureCount: readFailures.length,
      reasons: distinct(entries.map((entry) => entry.reason)),
      skipReasons: distinct(skipped.map((skip) => skip.reason)),
      readFailureSteps: distinct(readFailures.map((failure) => failure.step)),
      readFailureKinds: distinct(readFailures.map((failure) => failure.errorKind)),
    },
  );
}

export type DoctorInventoryLogOutcome = "written" | "no-state-dir" | "sink-unavailable";

export interface DoctorInventoryLogDeps {
  // The CLI's log helper; loading it loads the server module, which may be what is broken.
  readonly loadSink: () => Promise<DoctorInventoryLogSink>;
  // Where a log that cannot be written is reported: the doctor's stderr.
  readonly notice: (text: string) => void;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly cwd?: string | undefined;
  readonly correlationId?: string | undefined;
}

// The log cannot record its own failure, so it goes to stderr, with its closed kind only.
function reportActivityLogUnavailable(error: unknown, notice: (text: string) => void): void {
  notice(
    `keiko doctor: the Activity Log could not be written (${installReadFailureKindOf(error)}); ` +
      "the report above is complete.\n",
  );
}

/**
 * Writes the doctor's one inventory line when the runtime state folder already exists. Never
 * throws: a sink that cannot be loaded or written is reported on stderr as `sink-unavailable`.
 */
export async function writeDoctorInventoryActivityLog(
  inventory: InstallInventory,
  deps: DoctorInventoryLogDeps,
): Promise<DoctorInventoryLogOutcome> {
  // The same resolver the process logger uses, so this check and the writer agree on the folder.
  const stateDir = resolveRuntimeStateDir(deps.env ?? process.env, deps.cwd ?? process.cwd());
  if (!existsSync(stateDir)) return "no-state-dir";
  try {
    const sink = await deps.loadSink();
    sink.write(doctorInventoryActivityLogEvent(inventory, deps.correlationId ?? randomUUID()));
    return "written";
  } catch (error) {
    reportActivityLogUnavailable(error, deps.notice);
    return "sink-unavailable";
  }
}
