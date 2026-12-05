import {
  appendDurableServerLogBatch,
  persistActivityLogEvents,
  resolveServerLogThreshold,
  type ServerLogEvent,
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
  "reconciliation",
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
const RECONCILIATION_STEPS = ["verified-no-effect", "released"] as const;
export interface JiraResolutionReceipt {
  readonly actionDigest: string;
  readonly attemptDigest: string;
  readonly correlationId: string;
}
type ReconciliationStep = (typeof RECONCILIATION_STEPS)[number];
type StandaloneEvidence =
  | JournalEvidence
  | { readonly unconfirmedWrites: boolean }
  | {
      readonly actionDigest?: string;
      readonly attemptDigest: string;
      readonly reconciliationStep?: ReconciliationStep;
    }
  | { readonly targetFailure: TargetFailure };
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
    unconfirmedWrites: { type: "boolean", dataClass: "closed-enum", required: false },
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
    attemptDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    reconciliationStep: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: RECONCILIATION_STEPS,
    },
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

function standaloneEvent(
  connector: Connector,
  correlationId: string,
  phase: Phase,
  outcome: Outcome,
  evidence?: StandaloneEvidence,
): ServerLogEvent {
  return activityLogEvent(
    STANDALONE,
    { correlationId, ...LIFECYCLE_LOGGING[outcome] },
    { connector, phase, outcome, ...evidence, completeness: "complete", loss: "none" },
  );
}

export function recordStandalone(
  log: ServerLogSink,
  connector: Connector,
  correlationId: string,
  phase: Phase,
  outcome: Outcome,
  evidence?: StandaloneEvidence,
): void {
  try {
    log.write(standaloneEvent(connector, correlationId, phase, outcome, evidence));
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

function durableLog(directory: string): ServerLogSink {
  const level = resolveServerLogThreshold(process.env);
  return {
    write: (event): void => {
      const receipt = appendDurableServerLogBatch(directory, {
        level,
        inspect: () => ({ status: "append", events: [event] }),
      });
      if (receipt.status !== "appended" || receipt.appendedCount !== 1)
        throw new Error("The standalone journal evidence could not be persisted.");
    },
  };
}

export function durableJournalEvidence(directory: string): RecordConnectorMutation {
  return journalEvidence(durableLog(directory));
}

export function durableJiraResolution(
  directory: string,
  { correlationId, ...receipt }: JiraResolutionReceipt,
  reconciliationStep: ReconciliationStep,
): boolean {
  return persistActivityLogEvents(directory, [
    standaloneEvent("jira", correlationId, "reconciliation", "ready", {
      ...receipt,
      reconciliationStep,
    }),
  ]);
}
