// Activity Log evidence of learning from conversation. Closed reasons and counts only: neither the
// person's words nor a learned fact ever enters the line.

import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type {
  FactChangeBasis,
  FactRelationLabel,
  SalienceDropReason,
} from "@oscharko-dev/keiko-memory-capture";

import { getServerLogger } from "./observability/index.js";

const MEMORY_LEARN_OPERATION_BASE = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  owner: "keiko-server",
  causal: "none",
  releaseImpact: "patch",
  category: "memory",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["memory-learned-facts"],
} as const;

// Written out because the catalog generator reads closed values from this file.
export const MEMORY_LEARN_SCHEMA_PATHS = ["json-schema", "prompt"] as const;

const MEMORY_LEARN_EXTRACTION_OPERATION = defineActivityLogOperation({
  ...MEMORY_LEARN_OPERATION_BASE,
  op: "memory.learn.extraction",
  emitter: "memory-learned-facts-log.logLearnedExtraction",
  fields: {
    attemptedCount: { type: "integer", dataClass: "count", required: true },
    malformedCount: { type: "integer", dataClass: "count", required: true },
    truncatedCount: { type: "integer", dataClass: "count", required: true },
    highCount: { type: "integer", dataClass: "count", required: true },
    mediumCount: { type: "integer", dataClass: "count", required: true },
    lowCount: { type: "integer", dataClass: "count", required: true },
    lastingCount: { type: "integer", dataClass: "count", required: true },
    eventCount: { type: "integer", dataClass: "count", required: true },
    planCount: { type: "integer", dataClass: "count", required: true },
    stateCount: { type: "integer", dataClass: "count", required: true },
    rawItemCount: { type: "integer", dataClass: "count", required: true },
    admittedCount: { type: "integer", dataClass: "count", required: true },
    knownFactCount: { type: "integer", dataClass: "count", required: true },
    sourceMessageCount: { type: "integer", dataClass: "count", required: true },
    // How the model was asked (#4697): the gateway enforced the schema, or the prompt carried it.
    schemaPath: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: MEMORY_LEARN_SCHEMA_PATHS,
    },
    // What capture proposed (#4697): decisions and reasons for learned decisions, before policy,
    // novelty and the write settle them; memory.learn.settled counts what was stored.
    decisionCandidateCount: { type: "integer", dataClass: "count", required: true },
    reasonCandidateCount: { type: "integer", dataClass: "count", required: true },
    // How the model labelled each item's subject (#4698): the label is only a hint that the
    // person's own words decide on, so a lab can see when the model mislabels first-person items.
    subjectSelfCount: { type: "integer", dataClass: "count", required: true },
    subjectTeamCount: { type: "integer", dataClass: "count", required: true },
    subjectOtherCount: { type: "integer", dataClass: "count", required: true },
    subjectUnclearCount: { type: "integer", dataClass: "count", required: true },
  },
  proofIds: ["memory.learn.extraction.line"],
});

export function logLearnedExtraction(
  fields: {
    readonly attemptedCount: number;
    readonly malformedCount: number;
    readonly truncatedCount: number;
    readonly highCount: number;
    readonly mediumCount: number;
    readonly lowCount: number;
    readonly lastingCount: number;
    readonly eventCount: number;
    readonly planCount: number;
    readonly stateCount: number;
    readonly rawItemCount: number;
    readonly admittedCount: number;
    readonly knownFactCount: number;
    readonly sourceMessageCount: number;
    readonly schemaPath: (typeof MEMORY_LEARN_SCHEMA_PATHS)[number];
    readonly decisionCandidateCount: number;
    readonly reasonCandidateCount: number;
    readonly subjectSelfCount: number;
    readonly subjectTeamCount: number;
    readonly subjectOtherCount: number;
    readonly subjectUnclearCount: number;
  },
  correlationId: string,
): void {
  getServerLogger().info(
    activityLogEvent(MEMORY_LEARN_EXTRACTION_OPERATION, { correlationId }, fields),
  );
}

// Count the turn's committed facts, decisions and reasons even if a later candidate fails (#4697).
// Replay skips committed records. A candidate refused by policy, the person or a changed record
// contributes nothing.
const MEMORY_LEARN_SETTLED_OPERATION = defineActivityLogOperation({
  ...MEMORY_LEARN_OPERATION_BASE,
  op: "memory.learn.settled",
  emitter: "memory-learned-facts-log.logLearnedSettlement",
  fields: {
    storedCount: { type: "integer", dataClass: "count", required: true },
    decisionCount: { type: "integer", dataClass: "count", required: true },
    reasonAddedCount: { type: "integer", dataClass: "count", required: true },
    sourceMessageCount: { type: "integer", dataClass: "count", required: true },
  },
  proofIds: ["memory.learn.settled.line"],
});

export function logLearnedSettlement(
  fields: {
    readonly storedCount: number;
    readonly decisionCount: number;
    readonly reasonAddedCount: number;
    readonly sourceMessageCount: number;
  },
  correlationId: string,
): void {
  getServerLogger().info(
    activityLogEvent(MEMORY_LEARN_SETTLED_OPERATION, { correlationId }, fields),
  );
}

// Written out because the catalog generator reads closed values from this file. The `satisfies`
// clauses and the test keep them equal to what capture can report.
export const MEMORY_LEARN_DROP_REASONS = [
  "no-evidence",
  "evidence-not-verbatim",
  "evidence-too-long",
  "not-clause-boundary",
  "question",
  "request",
  "past-statement",
  "quoted",
  "hypothetical",
  "ironic",
  "negated-context",
  "uncertain",
  "not-self",
  "we-statement",
  "no-first-person",
  "third-party",
  "not-entailed",
  "polarity-changed",
  "personal-identifier",
  "unknown-type",
  "missing-kind",
  "unknown-kind",
  "unknown-relevance",
  "missing-relevance",
  "unknown-relation",
  "unknown-subject",
  "invalid-target",
  "malformed-item",
  "low-relevance",
  "truncated",
  "invalid-turn",
  "malformed-answer",

  "denied-content",
  "decision-unstructured",
  "decision-not-chosen",
  "decision-unanchored",
  "decision-ambiguous",
  "decision-reason-disowned",
  "decision-reason-kept",
] as const satisfies readonly SalienceDropReason[];

const MEMORY_LEARN_DROPPED_OPERATION = defineActivityLogOperation({
  ...MEMORY_LEARN_OPERATION_BASE,
  op: "memory.learn.dropped",
  emitter: "memory-learned-facts-log.logLearnedDrop",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: MEMORY_LEARN_DROP_REASONS,
    },
    count: { type: "integer", dataClass: "count", required: true },
    sourceMessageCount: { type: "integer", dataClass: "count", required: true },
  },
  proofIds: ["memory.learn.dropped.line"],
});

export function logLearnedDrop(
  reason: SalienceDropReason,
  count: number,
  sourceMessageCount: number,
  correlationId: string,
): void {
  getServerLogger().info(
    activityLogEvent(
      MEMORY_LEARN_DROPPED_OPERATION,
      { correlationId },
      { reason, count, sourceMessageCount },
    ),
  );
}

export const LEARNED_RELATION_DECISIONS = [
  "new",
  "confirmed",
  "merged",
  "superseded",
  // A reason the person gave was added to a decision Keiko learned, in place (#4697).
  "reason-added",
  "supersession-proposed",
  "unconfirmed-dropped",
  "refused",
] as const;

export type LearnedRelationDecision = (typeof LEARNED_RELATION_DECISIONS)[number];

export const MEMORY_LEARN_RELATION_LABELS = [
  "new",
  "same",
  "update",
  "contradiction",
] as const satisfies readonly FactRelationLabel[];

export const MEMORY_LEARN_CHANGE_BASES = [
  "reversed",
  "number-changed",
  "polarity-changed",
  "slot-changed",
  "stated-change",
  "completed-change",
  "validity-changed",
  "details-added",
  "labelled-change",
] as const satisfies readonly FactChangeBasis[];

const MEMORY_LEARN_RELATION_OPERATION = defineActivityLogOperation({
  ...MEMORY_LEARN_OPERATION_BASE,
  op: "memory.learn.relation",
  emitter: "memory-learned-facts-log.logLearnedRelation",
  fields: {
    label: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: MEMORY_LEARN_RELATION_LABELS,
    },
    decision: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: LEARNED_RELATION_DECISIONS,
    },
    basis: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: MEMORY_LEARN_CHANGE_BASES,
    },
    sourceMessageCount: { type: "integer", dataClass: "count", required: true },
  },
  proofIds: ["memory.learn.relation.line"],
});

export function logLearnedRelation(
  fields: {
    readonly label: FactRelationLabel;
    readonly decision: LearnedRelationDecision;
    readonly basis?: FactChangeBasis;
    readonly sourceMessageCount: number;
  },
  correlationId: string,
): void {
  getServerLogger().info(
    activityLogEvent(MEMORY_LEARN_RELATION_OPERATION, { correlationId }, fields),
  );
}

const MEMORY_RECALL_WINDOW_OPERATION = defineActivityLogOperation({
  ...MEMORY_LEARN_OPERATION_BASE,
  op: "memory.recall.window",
  emitter: "memory-learned-facts-log.logRecallWindow",
  fields: {
    activeCount: { type: "integer", dataClass: "count", required: true },
    readLimit: { type: "integer", dataClass: "count", required: true },
    windowExceeded: { type: "boolean", dataClass: "closed-enum", required: true },
    durationMs: { type: "integer", dataClass: "duration", required: true },
  },
  proofIds: ["memory.recall.window.line"],
});

export function logRecallWindow(
  fields: {
    readonly activeCount: number;
    readonly readLimit: number;
    readonly windowExceeded: boolean;
    readonly durationMs: number;
  },
  correlationId: string,
): void {
  getServerLogger().info(
    activityLogEvent(MEMORY_RECALL_WINDOW_OPERATION, { correlationId }, fields),
  );
}
