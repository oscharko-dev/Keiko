// Git locks a crashed Keiko left in a checkout. Keiko signs the locks it creates, so before a Git
// write it can release exactly those whose process is proved gone; every other lock stays and the
// write reports it as held. The line says who released how many, never which path or branch.
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { releaseAbandonedGitLocks } from "@oscharko-dev/keiko-workspace/internal/git-index";
import { correlationIdOrUnknown } from "../correlation.js";

const ABANDONED_LOCK_CALLERS = [
  "git-mutation",
  "pull",
  "pull-request-switch",
  "branch-selection",
  "turn-index",
] as const;
export type AbandonedGitLockCaller = (typeof ABANDONED_LOCK_CALLERS)[number];

const LOCK_RELEASED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.abandoned-lock.released",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "gitDelivery/abandonedGitLocks.logAbandonedGitLocksReleased",
  fields: {
    caller: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [...ABANDONED_LOCK_CALLERS],
    },
    lockCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["git-delivery-precondition"],
  proofIds: ["git.abandoned-lock.released.emitted-line"],
  releaseImpact: "patch",
});

export function logAbandonedGitLocksReleased(
  log: ServerLogSink,
  facts: { readonly caller: AbandonedGitLockCaller; readonly lockCount: number },
  correlationId: string | undefined,
): void {
  log.write(
    activityLogEvent(
      LOCK_RELEASED_OPERATION,
      { level: "info", correlationId: correlationIdOrUnknown(correlationId) },
      facts,
    ),
  );
}

/** Releases what a dead Keiko process left before a Git write outside the mutation adapter. */
export function releaseAbandonedLocksBefore(
  caller: AbandonedGitLockCaller,
  root: string,
  log: ServerLogSink,
  correlationId: string | undefined,
): void {
  const lockCount = releaseAbandonedGitLocks(root);
  if (lockCount > 0) logAbandonedGitLocksReleased(log, { caller, lockCount }, correlationId);
}
