import {
  appendDurableServerLogBatch,
  resolveServerLogThreshold,
  type ServerLogSink,
} from "@oscharko-dev/keiko-activity-log";
import type { RecordConnectorMutation } from "@oscharko-dev/keiko-connector-runtime/journal";
import {
  activityLogEvent,
  defineActivityLogOperation,
  recordActivityLogLoss,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

type Connector = "jira" | "github";
const CONNECTOR_TYPES = ["jira", "github"] as const;
const PHASES = [
  "startup",
  "stdio",
  "target-admission",
  "credential-floor",
  "operation",
  "mutation",
  "template",
] as const;
type Phase = (typeof PHASES)[number];
const TARGET_FAILURES = [
  "timeout",
  "network",
  "tls",
  "http-response",
  "response-too-large",
  "invalid-identity",
] as const;
export type TargetFailure = (typeof TARGET_FAILURES)[number];
const LIFECYCLE_OUTCOMES = ["ready", "not-dispatched", "refused", "failed"] as const;
type Outcome = (typeof LIFECYCLE_OUTCOMES)[number];
const JOURNAL_EVENTS = ["prepared", "replayed", "dispatched", "response", "settled"] as const;
const JOURNAL_OUTCOMES = [
  "none",
  "not-dispatched",
  "rejected",
  "succeeded",
  "succeeded-unconfirmed",
  "unknown",
] as const;
const JOURNAL_LIFECYCLE = {
  none: "ready",
  "not-dispatched": "not-dispatched",
  rejected: "refused",
  succeeded: "ready",
  "succeeded-unconfirmed": "failed",
  unknown: "failed",
} as const satisfies Record<(typeof JOURNAL_OUTCOMES)[number], Outcome>;
const LIFECYCLE_LOGGING = {
  ready: { level: "info" },
  "not-dispatched": { level: "warn", errorKind: "cancelled" },
  refused: { level: "warn", errorKind: "permission-denied" },
  failed: { level: "error", errorKind: "unavailable" },
} as const;
interface JournalEvidence {
  readonly journalEvent: (typeof JOURNAL_EVENTS)[number];
  readonly journalOutcome: (typeof JOURNAL_OUTCOMES)[number];
  readonly actionDigest: string;
}
const STANDALONE = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "connector.standalone.lifecycle",
  category: "process",
  owner: "keiko-connector-mcp",
  emitter: "activity.recordStandalone",
  fields: {
    connector: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: CONNECTOR_TYPES,
    },
    phase: { type: "string", dataClass: "closed-enum", required: true, values: PHASES },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: LIFECYCLE_OUTCOMES,
    },
    journalEvent: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: JOURNAL_EVENTS,
    },
    journalOutcome: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: JOURNAL_OUTCOMES,
    },
    actionDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    targetFailure: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: TARGET_FAILURES,
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["standalone-connector"],
  proofIds: ["connector.standalone.lifecycle.line"],
  releaseImpact: "minor",
});

export function recordStandalone(
  log: ServerLogSink,
  connector: Connector,
  correlationId: string,
  phase: Phase,
  outcome: Outcome,
  evidence?: JournalEvidence | { readonly targetFailure: TargetFailure },
): void {
  try {
    log.write(
      activityLogEvent(
        STANDALONE,
        { correlationId, ...LIFECYCLE_LOGGING[outcome] },
        { connector, phase, outcome, ...evidence, completeness: "complete", loss: "none" },
      ),
    );
  } catch {
    recordActivityLogLoss("port-sink-failed");
    if (
      evidence !== undefined &&
      "journalEvent" in evidence &&
      (evidence.journalEvent === "prepared" || evidence.journalEvent === "dispatched")
    )
      throw new Error("The standalone journal evidence could not be recorded.");
  }
}

export function journalEvidence(log: ServerLogSink): RecordConnectorMutation {
  return (record, journalEvent) => {
    const journalOutcome = record.outcome ?? "none";
    recordStandalone(
      log,
      record.sourceKind === "configured-mcp" ? "github" : "jira",
      record.correlationId,
      "mutation",
      JOURNAL_LIFECYCLE[journalOutcome],
      { journalEvent, journalOutcome, actionDigest: record.actionDigest },
    );
  };
}

export function durableJournalEvidence(directory: string): RecordConnectorMutation {
  const level = resolveServerLogThreshold(process.env);
  return journalEvidence({
    write: (event): void => {
      const receipt = appendDurableServerLogBatch(directory, {
        level,
        inspect: () => ({ status: "append", events: [event] }),
      });
      if (receipt.status !== "appended" || receipt.appendedCount !== 1)
        throw new Error("The standalone journal evidence could not be persisted.");
    },
  });
}
