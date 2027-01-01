import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { emitSecurityLogEvent, type SecurityLogSink } from "@oscharko-dev/keiko-security";
import type { LaunchFailureReason } from "./launch-failure-note.js";
import type { SmartAppControlState } from "./windows-smart-app-control.js";

/**
 * One line for every `portable launch` that ends non-zero (#4358): the closed reason of the failure,
 * body-free. A start that gave up used to leave a line only for the few causes that had their own
 * event (the health wait, the native-runtime refusals); a busy port, a pid that could not be
 * published, a busy setup lock or a refused registration ended with a text on a stream nobody reads
 * under a double-click and no line at all. The command emits it once, when it returns, through the
 * invocation's own sink; the deferred Windows collector is flushed before the process can end.
 */
const PORTABLE_LAUNCH_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "portable.launch.failed",
  category: "diagnostic",
  owner: "keiko-cli",
  emitter: "portable-launch-failure.emitPortableLaunchFailed",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      // Literal: the registry generator reads the values statically. A test keeps this list equal to
      // LAUNCH_FAILURE_REASONS (portable-launch-failure.activity-log-proof.test.ts).
      values: [
        "port-in-use",
        "stale-shutdown-request",
        "invalid-launch-id",
        "missing-child-pid",
        "pid-publication",
        "state-dir",
        "state-dir-in-start-folder",
        "spawn-refused",
        "health-timeout",
        "process-exited",
        "data-folder-in-use",
        "data-from-newer-version",
        "update-record-damaged",
        "disk-full",
        "data-folder-not-writable",
        "identity-mismatch",
        "stop-failed",
        "browser-handoff",
        "native-runtime-unverified",
        "native-ownership",
        "lifecycle-busy",
        "setup-busy",
        "setup-failed",
        "recovery-required",
        "registration-invalid",
        "upgrade-failed",
        "macos-activation",
        "launch-error",
        "installed-launcher-unavailable",
        "fatal",
      ],
    },
    // Whether the failure note for the native launcher's box was left (Windows double-click only).
    launcherBox: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["written", "not-requested", "failed"],
    },
    // The Windows Smart App Control state when the start failed (#4569): `on` is enabled policy,
    // not proof of a block. Literal, like `reason`; a test keeps it equal to
    // SMART_APP_CONTROL_STATES.
    smartAppControl: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["on", "evaluation", "off", "unknown", "not-windows"],
    },
  },
  causal: "none",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["portable-launch-failure"],
  proofIds: ["portable.launch.failed.emitted-line"],
  releaseImpact: "patch",
});

const CONFLICT_REASONS: ReadonlySet<LaunchFailureReason> = new Set([
  "port-in-use",
  "setup-busy",
  "identity-mismatch",
  "data-folder-in-use",
  "data-from-newer-version",
]);

const DENIED_REASONS: ReadonlySet<LaunchFailureReason> = new Set([
  "state-dir",
  "state-dir-in-start-folder",
  "data-folder-not-writable",
]);

function errorKindFor(reason: LaunchFailureReason): ActivityLogErrorKind {
  if (reason === "health-timeout") return "timeout";
  if (CONFLICT_REASONS.has(reason)) return "conflict";
  if (DENIED_REASONS.has(reason)) return "permission-denied";
  return "unavailable";
}

export function emitPortableLaunchFailed(
  sink: SecurityLogSink | undefined,
  reason: LaunchFailureReason,
  note: "written" | "not-requested" | "failed",
  smartAppControl: SmartAppControlState,
): void {
  emitSecurityLogEvent(
    sink,
    activityLogEvent(
      PORTABLE_LAUNCH_FAILED_OPERATION,
      { level: "error", errorKind: errorKindFor(reason) },
      { reason, launcherBox: note, smartAppControl },
    ),
  );
}

/** What a failed start finds out about its folders last: it explains the step that failed first. */
const FOLDER_CAUSES: ReadonlySet<LaunchFailureReason> = new Set([
  "disk-full",
  "data-folder-not-writable",
]);

/** The first reason a start recorded: the earliest cause is the most specific one. */
export class LaunchFailureRecorder {
  private first: LaunchFailureReason | undefined;

  public record(reason: LaunchFailureReason): void {
    if (this.first === undefined || FOLDER_CAUSES.has(reason)) this.first = reason;
  }

  public get reason(): LaunchFailureReason | undefined {
    return this.first;
  }
}

/** A refusal of the launch itself, with the closed reason the person's box and the log carry. */
export class PortableLaunchRefusal extends Error {
  public constructor(
    message: string,
    public readonly reason: LaunchFailureReason,
  ) {
    super(message);
    this.name = "PortableLaunchRefusal";
  }
}
