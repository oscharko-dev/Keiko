// The one Activity Log line `keiko doctor` leaves (#3618): counts per kind and status, the number of
// places not checked, shadowed PATH installs and failed reads, and the distinct reason codes,
// read steps and closed error kinds. Never an install's location or version, a user name or a PATH
// entry: the terminal shows those, the log does not.
//
// The line goes through the CLI's own log helper (`cliActivityLogSink`) and only when the runtime
// state folder already exists, so a `keiko doctor` run never creates `.keiko`. The caller prints its
// whole report and fixes its exit code first; a log that cannot be loaded never hides the report.
// This module loads the Activity Log package lazily after printing the inventory.

import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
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
import { loadActivityLog } from "./lazy-modules.js";

// Every count of the line has the same shape.
const COUNT_FIELD = { type: "integer", dataClass: "count", required: true } as const;

export const DOCTOR_INVENTORY_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "cli.doctor.inventory",
  category: "diagnostic",
  owner: "keiko-cli",
  emitter: "install-inventory-activity-log.doctorInventoryActivityLogEvent",
  fields: {
    entryCount: COUNT_FIELD,
    runningEntryCount: COUNT_FIELD,
    runningVersionDiffers: { type: "boolean", dataClass: "closed-enum", required: false },
    runningPathRole: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["winner", "shadowed", "not-on-path"],
    },
    projectBuildCount: COUNT_FIELD,
    projectPackageCount: COUNT_FIELD,
    pathShimCount: COUNT_FIELD,
    portableRegistrationCount: COUNT_FIELD,
    launcherRecordCount: COUNT_FIELD,
    currentCount: COUNT_FIELD,
    staleCount: COUNT_FIELD,
    unsupportedCount: COUNT_FIELD,
    ambiguousCount: COUNT_FIELD,
    repairRequiredCount: COUNT_FIELD,
    shadowedCount: COUNT_FIELD,
    skippedCount: COUNT_FIELD,
    readFailureCount: COUNT_FIELD,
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
        "launcher-state-unreadable",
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
      maxItems: 18,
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
        "launcher-records-truncated",
      ],
      maxItems: 8,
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
        "portable-setup-manifest",
        "launcher-shortcut",
        "launcher-state",
      ],
      maxItems: 8,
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
  const running = entries.find((entry) => entry.kind === "running-entry");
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
      runningVersionDiffers: running?.installedVersion !== undefined,
      runningPathRole: running?.pathRole ?? "not-on-path",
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
      skippedCount: skipped.reduce((count, item) => count + (item.count ?? 1), 0),
      readFailureCount: readFailures.length,
      reasons: distinct(entries.map((entry) => entry.reason)),
      skipReasons: distinct(skipped.map((skip) => skip.reason)),
      readFailureSteps: distinct(readFailures.map((failure) => failure.step)),
      readFailureKinds: distinct(readFailures.map((failure) => failure.errorKind)),
    },
  );
}

type StateDirResolver = (env: Readonly<Record<string, string | undefined>>, cwd: string) => string;

async function defaultStateDirResolver(): Promise<StateDirResolver> {
  return (await loadActivityLog()).resolveRuntimeStateDir;
}

export type DoctorInventoryLogOutcome = "submitted" | "no-state-dir" | "sink-unavailable";

export interface DoctorInventoryLogDeps {
  // The CLI's log helper; loading it loads the server module, which may be what is broken.
  readonly loadSink: () => Promise<DoctorInventoryLogSink>;
  // The process logger's own state folder resolver; loading it loads the Activity Log package.
  readonly loadStateDirResolver?: (() => Promise<StateDirResolver>) | undefined;
  // Where a log that cannot be written is reported: the doctor's stderr.
  readonly notice: (text: string) => void;
  // The doctor's own environment and working folder, the ones its inventory was collected with.
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly correlationId?: string | undefined;
}

// The log cannot record its own failure, so it goes to stderr, with its closed kind only.
function reportActivityLogUnavailable(
  error: unknown,
  writing: boolean,
  notice: (text: string) => void,
): void {
  const kind = installReadFailureKindOf(error);
  const fallback = writing ? "write-failed" : "unavailable";
  const outcome = kind === "read-failed" ? fallback : kind;
  notice(
    `keiko doctor: the Activity Log could not be written (${outcome}); ` +
      "the report above is complete.\n",
  );
}

/**
 * Submits the inventory to the Activity Log when its state folder exists. An unavailable helper
 * or a throwing injected sink produces a notice. The process logger reports its own storage loss.
 */
export async function writeDoctorInventoryActivityLog(
  inventory: InstallInventory,
  deps: DoctorInventoryLogDeps,
): Promise<DoctorInventoryLogOutcome> {
  let writing = false;
  try {
    // The same resolver the process logger uses, so this check and the writer agree on the folder.
    const resolveStateDir = await (deps.loadStateDirResolver ?? defaultStateDirResolver)();
    const stateDir = resolveStateDir(deps.env, deps.cwd);
    const stateExists = (): boolean =>
      statSync(stateDir, { throwIfNoEntry: false })?.isDirectory() === true;
    if (!stateExists()) return "no-state-dir";
    const sink = await deps.loadSink();
    if (!stateExists()) return "no-state-dir";
    writing = true;
    sink.write(doctorInventoryActivityLogEvent(inventory, deps.correlationId ?? randomUUID()));
    return "submitted";
  } catch (error) {
    reportActivityLogUnavailable(error, writing, deps.notice);
    return "sink-unavailable";
  }
}
