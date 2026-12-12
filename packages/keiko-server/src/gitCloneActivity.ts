// Activity-log evidence for how one repository clone ended (AGENTS.md §8 Rule 1). The clone route
// answers a streamed failure as HTTP 200 and removes a folder without a trace; the git process line
// exists only for a failed Git run. This is the one body-free line that says how the clone ended,
// whether the staging folder was removed again, and whether the Pod connection carried it. Closed
// values and counts only: never a path, an address, a host or a git message.

import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { ServerLogSink } from "./observability/index.js";

export type CloneOutcome =
  | "cloned"
  | "cancelled"
  | "failed"
  | "destination-taken"
  | "publish-failed"
  | "registration-failed"
  | "connection-unavailable"
  | "no-repository";

const GIT_CLONE_OUTCOME_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.clone.outcome",
  category: "process",
  owner: "keiko-server",
  emitter: "gitCloneActivity.recordCloneOutcome",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "cloned",
        "cancelled",
        "failed",
        "destination-taken",
        "publish-failed",
        "registration-failed",
        "connection-unavailable",
        "no-repository",
      ],
    },
    removed: { type: "boolean", dataClass: "closed-enum", required: true },
    connected: { type: "boolean", dataClass: "closed-enum", required: true },
    filtersSkipped: { type: "boolean", dataClass: "closed-enum", required: true },
    publishAttempts: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["git-clone-outcome"],
  proofIds: ["git.clone.outcome.emitted-line"],
  releaseImpact: "minor",
});

const OUTCOME_ERROR_KIND: Readonly<Record<CloneOutcome, ActivityLogErrorKind | undefined>> = {
  cloned: undefined,
  cancelled: "cancelled",
  failed: "unavailable",
  "destination-taken": "target-exists",
  "publish-failed": "write-failed",
  "registration-failed": "write-failed",
  "connection-unavailable": "unavailable",
  // Git finished, but the folder holds no repository of its own: nothing was checked out or added.
  "no-repository": "unsafe-target",
};

export interface CloneOutcomeFacts {
  readonly outcome: CloneOutcome;
  readonly status: number;
  /** The staging folder of this run was removed (never a folder the run did not create). */
  readonly removed: boolean;
  /** The Pod connection's credential carried the transfer. */
  readonly connected: boolean;
  /** Configured checkout filters were skipped, so large-file content may be pointers. */
  readonly filtersSkipped: boolean;
  /** Rename attempts the publish made (a count, never a path); absent before the publish ran. */
  readonly publishAttempts?: number;
}

export function recordCloneOutcome(
  log: ServerLogSink,
  correlationId: string,
  facts: CloneOutcomeFacts,
): void {
  const errorKind = OUTCOME_ERROR_KIND[facts.outcome];
  log.write(
    activityLogEvent(
      GIT_CLONE_OUTCOME_OPERATION,
      {
        correlationId,
        status: facts.status,
        level: facts.outcome === "cloned" || facts.outcome === "cancelled" ? "info" : "warn",
        ...(errorKind === undefined ? {} : { errorKind }),
      },
      {
        outcome: facts.outcome,
        removed: facts.removed,
        connected: facts.connected,
        filtersSkipped: facts.filtersSkipped,
        ...(facts.publishAttempts === undefined ? {} : { publishAttempts: facts.publishAttempts }),
      },
    ),
  );
}
