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
const JOURNAL_EVENTS = ["prepared", "replayed", "dispatched", "response", "settled"] as const;
const JOURNAL_OUTCOMES = [
  "none",
  "not-dispatched",
  "rejected",
  "succeeded",
  "succeeded-unconfirmed",
  "unknown",
] as const;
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
      values: ["ready", "refused", "failed"],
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
  outcome: "ready" | "refused" | "failed",
  journal?: JournalEvidence,
): void {
  try {
    log.write(
      activityLogEvent(
        STANDALONE,
        outcome === "ready"
          ? { correlationId, level: "info" }
          : {
              correlationId,
              level: outcome === "refused" ? "warn" : "error",
              errorKind: outcome === "refused" ? "permission-denied" : "unavailable",
            },
        { connector, phase, outcome, ...journal, completeness: "complete", loss: "none" },
      ),
    );
  } catch {
    recordActivityLogLoss("port-sink-failed");
    if (journal?.journalEvent === "prepared" || journal?.journalEvent === "dispatched")
      throw new Error("The standalone journal evidence could not be recorded.");
  }
}

export function journalEvidence(log: ServerLogSink): RecordConnectorMutation {
  return (record, journalEvent) => {
    recordStandalone(
      log,
      record.sourceKind === "configured-mcp" ? "github" : "jira",
      record.correlationId,
      "mutation",
      record.outcome === "unknown" || record.outcome === "succeeded-unconfirmed"
        ? "failed"
        : "ready",
      { journalEvent, journalOutcome: record.outcome ?? "none", actionDigest: record.actionDigest },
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
