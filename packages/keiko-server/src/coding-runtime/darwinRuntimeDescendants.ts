import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { causeChain, keikoStackFrames } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  DescendantSweeper,
  sweepProvesEnd,
  type DescendantSweep,
  type DescendantSweepOptions,
} from "@oscharko-dev/keiko-sandbox";

// #3899 AC2 / #3901 AC3: the sweep that ends and proves the end of everything a macOS run started
// is keiko-sandbox's (darwin-descendant-sweep.ts), shared with the governed command boundary in
// keiko-tools (#4878). This module records each sweep of the native coding runtime on the activity
// log; the proof itself is not restated here.

export {
  sweepProvesEnd,
  tablesProveNoMember,
  type DescendantSweep,
  type DescendantSweepOutcome,
} from "@oscharko-dev/keiko-sandbox";

export interface DescendantTrackerOptions extends Omit<DescendantSweepOptions, "onSwept"> {
  readonly runId: string;
  readonly activityLog: ServerLogSink;
}

export const RUNTIME_DESCENDANTS_SWEPT_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.descendants.swept",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.darwinRuntimeDescendants.recordDescendantSweep",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "clean",
        "reaped",
        "survivors",
        "unproven",
        "listing-failed",
        "membership-unavailable",
      ],
    },
    gitAdmission: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "no-checkout",
        "lookup-failed",
        "attestation-failed",
        "attested",
        "fallback-attested",
      ],
    },
    roundCount: { type: "integer", dataClass: "count", required: true },
    checkCount: { type: "integer", dataClass: "count", required: true },
    identityProofCount: { type: "integer", dataClass: "count", required: true },
    memberCount: { type: "integer", dataClass: "count", required: true },
    durationMs: { type: "integer", dataClass: "duration", required: true },
    frames: {
      type: "string-array",
      dataClass: "opaque-id",
      required: false,
      maxLength: 512,
      maxItems: 8,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "process-lifecycle",
  diagnosticWhen: [
    {
      field: "outcome",
      values: ["survivors", "unproven", "listing-failed", "membership-unavailable"],
    },
  ],
  failureClasses: ["coding-runtime-descendant-sweep"],
  proofIds: ["coding-runtime.descendants.swept.emitted-line"],
  releaseImpact: "patch",
});

/** The run's sweep, recorded on the activity log under the run's correlation. */
export class RuntimeDescendantTracker extends DescendantSweeper {
  public constructor(options: DescendantTrackerOptions) {
    const { runId, activityLog, ...sweep } = options;
    super({
      ...sweep,
      onSwept: (result, durationMs): void => {
        recordDescendantSweep({ activityLog, runId }, result, durationMs);
      },
    });
  }
}

export function recordDescendantSweep(
  target: { readonly activityLog: ServerLogSink; readonly runId: string },
  sweep: DescendantSweep,
  durationMs: number,
): void {
  const { activityLog, runId } = target;
  const failed = !sweepProvesEnd(sweep);
  activityLog.write(
    activityLogEvent(
      RUNTIME_DESCENDANTS_SWEPT_OPERATION,
      failed
        ? { level: "warn", correlationId: runId, errorKind: "internal" }
        : { level: "info", correlationId: runId },
      {
        outcome: sweep.outcome,
        ...(sweep.gitAdmission === undefined ? {} : { gitAdmission: sweep.gitAdmission }),
        roundCount: sweep.roundCount,
        checkCount: sweep.checkCount,
        identityProofCount: sweep.identityProofCount,
        memberCount: sweep.memberCount,
        durationMs: Math.max(0, Math.round(durationMs)),
        ...(sweep.error === undefined
          ? {}
          : { frames: keikoStackFrames(sweep.error), causeChain: causeChain(sweep.error) }),
      },
    ),
  );
}
