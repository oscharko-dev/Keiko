import {
  appendDurableServerLogBatch,
  causeChain,
  contentFreeErrorClass,
  persistActivityLogEvents,
  reportServerLogFailure,
  resolveServerLogThreshold,
  serverLogLevelEnabled,
  type ServerLogEvent,
  type ServerLogSink,
} from "@oscharko-dev/keiko-activity-log";
import type { ConnectorTemplateFailure } from "@oscharko-dev/keiko-mcp";
import type { RecordConnectorMutation } from "@oscharko-dev/keiko-connector-runtime/journal";
import { GITHUB_CONNECTION_FAILURE_REASONS } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  activityLogEvent,
  defineActivityLogOperation,
  recordActivityLogLoss,
  type ActivityLogErrorKind,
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
/** A `--check` is not a serving start: the startup lines say which of the two they belong to. */
const MODES = ["check", "serve"] as const;
export type StandaloneMode = (typeof MODES)[number];
const TARGET_FAILURES = [
  "timeout",
  "network",
  "tls",
  "http-response",
  "response-too-large",
  "invalid-identity",
  ...GITHUB_CONNECTION_FAILURE_REASONS,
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
const STARTUP_REASONS = [
  "config-unreadable",
  "config-permission",
  "config-invalid",
  "credential-unusable",
  "state-unavailable",
  "target-verification",
  "internal",
] as const;
export type StartupReason = (typeof STARTUP_REASONS)[number];
const TEMPLATE_FAILURES: readonly ConnectorTemplateFailure[] = [
  "source-unavailable",
  "credential-floor",
  "aborted",
];
const STARTUP_ERROR_KINDS = {
  "config-unreadable": "unavailable",
  "config-permission": "permission-denied",
  "config-invalid": "invalid-request",
  "credential-unusable": "permission-denied",
  "state-unavailable": "unavailable",
  "target-verification": "unavailable",
  internal: "internal",
} as const;
interface StartupEvidence {
  readonly mode: StandaloneMode;
  readonly unconfirmedWrites?: boolean;
}
interface FailureEvidence {
  readonly mode?: StandaloneMode;
  readonly causeChain: readonly string[];
  readonly startupReason?: StartupReason;
  readonly templateFailure?: ConnectorTemplateFailure;
  readonly shutdownReason?: "drain-deadline";
  readonly unsettledInvocations?: number;
}

export function connectorCauseChain(error: unknown): readonly string[] {
  return [contentFreeErrorClass(error), ...causeChain(error, 4)];
}
export interface JiraResolutionReceipt {
  readonly actionDigest: string;
  readonly attemptDigest: string;
  readonly correlationId: string;
}
type ReconciliationStep = (typeof RECONCILIATION_STEPS)[number];
type StandaloneEvidence =
  | JournalEvidence
  | FailureEvidence
  | StartupEvidence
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
    mode: { type: "string", dataClass: "closed-enum", required: false, values: MODES },
    unconfirmedWrites: { type: "boolean", dataClass: "closed-enum", required: false },
    startupReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: STARTUP_REASONS,
    },
    templateFailure: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: TEMPLATE_FAILURES,
    },
    shutdownReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["drain-deadline"],
    },
    unsettledInvocations: { type: "integer", dataClass: "count", required: false },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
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

export function reportStandaloneCleanupFailure(correlationId: string, error: unknown): void {
  reportServerLogFailure(error, {
    op: STANDALONE.op,
    correlationId,
    errorKind: "internal",
    loss: "event-location-unknown",
  });
}

function standaloneEvent(
  connector: Connector,
  correlationId: string,
  phase: Phase,
  outcome: Outcome,
  evidence?: StandaloneEvidence,
): ServerLogEvent {
  const lifecycle = LIFECYCLE_LOGGING[outcome];
  const errorKind = failureKind(lifecycle, evidence);
  return activityLogEvent(
    STANDALONE,
    { correlationId, level: lifecycle.level, ...(errorKind === undefined ? {} : { errorKind }) },
    { connector, phase, outcome, ...evidence, completeness: "complete", loss: "none" },
  );
}

function failureKind(
  lifecycle: (typeof LIFECYCLE_LOGGING)[Outcome],
  evidence: StandaloneEvidence | undefined,
): ActivityLogErrorKind | undefined {
  if (evidence !== undefined && "causeChain" in evidence) {
    if (evidence.startupReason !== undefined) return STARTUP_ERROR_KINDS[evidence.startupReason];
    if (evidence.templateFailure === "aborted") return "cancelled";
    if (evidence.shutdownReason === "drain-deadline") return "timeout";
  }
  return "errorKind" in lifecycle ? lifecycle.errorKind : undefined;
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

function isLogged(event: ServerLogEvent): boolean {
  return serverLogLevelEnabled(event.level ?? "info", resolveServerLogThreshold(process.env));
}

/**
 * Appends each event as its own durable batch, so a process that does not own the writer can log.
 * An event that is not persisted throws, also when the configured level leaves it out: the journal
 * must not act on evidence that is missing. The batch itself is judged as `info` whatever it holds,
 * so the event's own level decides here.
 */
export function durableLog(directory: string): ServerLogSink {
  return {
    write: (event): void => {
      if (!isLogged(event) || !persistsDurably(directory, event))
        throw new Error("The standalone journal evidence could not be persisted.");
    },
  };
}

function persistsDurably(directory: string, event: ServerLogEvent): boolean {
  const receipt = appendDurableServerLogBatch(directory, {
    level: "debug",
    inspect: () => ({ status: "append", events: [event] }),
  });
  return receipt.status === "appended" && receipt.appendedCount === 1;
}

/**
 * Records what the check of an accepted state directory reported. The log lives in that directory,
 * so the caller holds the lines until the check has passed. A line that cannot be written is
 * reported on stderr and counted as lost; it does not fail the caller.
 */
export function recordDirectoryInspection(
  directory: string,
  events: readonly ServerLogEvent[],
): void {
  const log = durableLog(directory);
  for (const event of events.filter(isLogged)) {
    try {
      log.write(event);
    } catch (error) {
      recordActivityLogLoss("port-sink-failed");
      reportServerLogFailure(error, {
        op: event.op,
        errorKind: "unavailable",
        loss: "event-dropped",
      });
    }
  }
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
