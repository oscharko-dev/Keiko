import { causeChain, keikoStackFrames } from "@oscharko-dev/keiko-activity-log";
import type { PatchApplyResult } from "@oscharko-dev/keiko-tools";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { correlationIdOrUnknown } from "../correlation.js";
import { processServerLogSink } from "../process-log-sink.js";

const CHANGESET_CLEANUP = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "editor.agent.changeset-cleanup",
  category: "security",
  owner: "keiko-server",
  emitter: "editor.changesetCleanupEvidence.recordChangesetCleanup",
  fields: {
    pendingCount: { type: "integer", dataClass: "count", required: true },
    recoveredCount: { type: "integer", dataClass: "count", required: true },
    storeFailureCount: { type: "integer", dataClass: "count", required: true },
    renameFallbackCount: { type: "integer", dataClass: "count", required: false },
    retainedCopyCount: { type: "integer", dataClass: "count", required: false },
    retainedCopyIds: {
      type: "string-array",
      dataClass: "opaque-id",
      required: false,
      maxLength: 64,
      maxItems: 16,
    },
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
  analyzerProjection: "timeline",
  failureClasses: ["coding-editor-mutation"],
  proofIds: ["editor.agent.changeset-cleanup.emitted-line"],
  releaseImpact: "patch",
});

export function recordChangesetCleanup(
  correlationId: string | undefined,
  {
    pendingCount,
    recoveredCount,
    storeFailureCount,
    renameFallbackCount,
  }: NonNullable<PatchApplyResult["cleanup"]>,
  error: unknown,
  retainedCopyIds?: readonly string[],
): void {
  const failed = pendingCount + storeFailureCount > 0;
  processServerLogSink().write(
    activityLogEvent(
      CHANGESET_CLEANUP,
      {
        correlationId: correlationIdOrUnknown(correlationId),
        ...(failed
          ? ({ level: "warn", errorKind: "internal" } as const)
          : ({ level: "info" } as const)),
      },
      {
        pendingCount,
        recoveredCount,
        storeFailureCount,
        ...(renameFallbackCount === undefined ? {} : { renameFallbackCount }),
        ...(retainedCopyIds === undefined
          ? {}
          : {
              retainedCopyCount: retainedCopyIds.length,
              retainedCopyIds: retainedCopyIds.slice(0, 16),
            }),
        ...(failed
          ? {
              frames: keikoStackFrames(error),
              causeChain: causeChain(new Error("changeset cleanup failed", { cause: error })),
            }
          : {}),
      },
    ),
  );
}
