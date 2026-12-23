// The Activity Log line of the question whether Windows runs script files for a check that ended
// silently (ADR-0043 D21). It holds the answer and its duration, never a command or an output.

import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { WindowsScriptProbeOutcome } from "@oscharko-dev/keiko-verification";
import { correlationIdOrUnknown } from "../correlation.js";

const WINDOWS_SCRIPT_PROBE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "editor.verification.windows-script-probe",
  category: "process",
  owner: "keiko-server",
  emitter: "editor.windowsScriptProbe.windowsScriptProbeRecorder",
  fields: {
    // `refused`: the script file of the probe did not run, so the check could not be completed.
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["refused", "ran", "inconclusive"],
    },
    durationMs: { type: "number", dataClass: "duration", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "capability",
  failureClasses: ["runtime-confinement-unavailable"],
  proofIds: ["editor.verification.windows-script-probe.emitted-line"],
  releaseImpact: "patch",
});

export function windowsScriptProbeRecorder(
  activityLog: ServerLogSink,
  correlationId: string | undefined,
): (outcome: WindowsScriptProbeOutcome, durationMs: number) => void {
  return (outcome, durationMs): void => {
    activityLog.write(
      activityLogEvent(
        WINDOWS_SCRIPT_PROBE_OPERATION,
        {
          correlationId: correlationIdOrUnknown(correlationId),
          ...(outcome === "refused"
            ? { level: "warn" as const, errorKind: "unavailable" as const }
            : {}),
        },
        { outcome, durationMs },
      ),
    );
  };
}
