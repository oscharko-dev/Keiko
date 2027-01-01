// One Activity Log line per completed search over at least one Knowledge Pod: which lanes answered, how many candidates each
// ranking rule touched and why a search returned nothing. It is written where the ranking happens, so
// every caller (Chat, the editor, repository search, evaluations) leaves the same evidence. Counts and
// closed values only: never a question, a term, a passage, a document name or a pod id.

import { randomUUID } from "node:crypto";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { ModelGatewayLogContext } from "@oscharko-dev/keiko-model-gateway";

import {
  emitKnowledgeLogEvent,
  knowledgeLogCorrelationId,
  type KnowledgeLogSink,
} from "../knowledge-log.js";
import type { LexicalActivity } from "./lexical-scope.js";
import type { RetrievalDiagnostics, SearchEmptyReason } from "./types.js";

const COUNT = { type: "integer", dataClass: "count", required: true } as const;

const KNOWLEDGE_POD_RANKED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "search.knowledge-pod.ranked",
  category: "search",
  owner: "keiko-local-knowledge",
  emitter: "retrieval/ranking-activity-log.logKnowledgePodRanking",
  fields: {
    retrievalMode: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["hybrid", "dense-only", "lexical-only", "lexical-degraded"],
    },
    retrievalStrategy: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["broad", "exact", "balanced"],
    },
    lexicalIndex: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["available", "missing", "query-error"],
    },
    admittedPodCount: COUNT,
    refusedPodCount: COUNT,
    queryVariantCount: COUNT,
    denseCandidateCount: COUNT,
    vectorRefreshFallbackCount: { ...COUNT, required: false },
    lexicalCandidateCount: COUNT,
    fusedCandidateCount: COUNT,
    returnedPassageCount: COUNT,
    lexicalOrFallbackUsed: { type: "boolean", dataClass: "closed-enum", required: true },
    lexicalPartialCoverageCount: COUNT,
    lexicalZeroCoverageCount: COUNT,
    lexicalCountQueryCount: COUNT,
    weightedTermGroupCount: COUNT,
    excessiveGroupCount: COUNT,
    weighedPassageCount: COUNT,
    weightRaisedPassageCount: COUNT,
    exactTermPassageCount: COUNT,
    exactReadAtBoundCount: COUNT,
    rareExactTermCount: COUNT,
    heldShareTieCount: COUNT,
    denseLeaderLiftCount: COUNT,
    denseLeaderLiftWithheldCount: COUNT,
    failedLexicalPassCount: COUNT,
    lexicalFailureKind: {
      type: "string",
      dataClass: "error-kind",
      required: false,
      maxLength: 64,
    },
    noEvidenceReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "no-vectors",
        "incompatible-embedding-identity",
        "dense-scan-too-large",
        "below-min-score",
        "embedding-failed",
        "policy-denied",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["knowledge-pod-keyword-query"],
  proofIds: ["search.knowledge-pod.ranked.line"],
  releaseImpact: "patch",
});

/** What the ranking rules did to one search's candidates. */
export interface RankingEffects {
  readonly lexicalZeroCoverageCount: number;
  /** Neighbours in the keyword lane that only the held share of the question puts in order. */
  readonly heldShareTieCount: number;
  /** Dense leaders a passage with a rare exact term kept below their floor. */
  readonly denseLeaderLiftWithheldCount: number;
}

export interface KnowledgePodRanking extends RankingEffects {
  readonly diagnostics: RetrievalDiagnostics;
  readonly activity: LexicalActivity;
  readonly durationMs: number;
  readonly admittedPodCount: number;
  readonly vectorRefreshFallbackCount: number;
  readonly refusedPodCount: number;
  readonly returnedPassageCount: number;
  readonly noEvidenceReason: SearchEmptyReason | undefined;
}

export function logKnowledgePodRanking(
  logSink: KnowledgeLogSink | undefined,
  context: ModelGatewayLogContext | undefined,
  ranking: KnowledgePodRanking,
): void {
  if (logSink === undefined) return;
  const { diagnostics, activity } = ranking;
  const parent = context?.parentCorrelationId;
  const failed = activity.failedPasses > 0;
  emitKnowledgeLogEvent(
    logSink,
    activityLogEvent(
      KNOWLEDGE_POD_RANKED,
      {
        level: failed ? "warn" : "info",
        ...(failed ? { errorKind: "unavailable" as const } : {}),
        durationMs: ranking.durationMs,
        correlationId: knowledgeLogCorrelationId(context?.correlationId ?? randomUUID()),
        ...(parent === undefined ? {} : { parentCorrelationId: knowledgeLogCorrelationId(parent) }),
      },
      {
        retrievalMode: diagnostics.mode,
        retrievalStrategy: diagnostics.strategy,
        lexicalIndex: diagnostics.lexicalIndex,
        queryVariantCount: diagnostics.queryVariantCount,
        denseCandidateCount: diagnostics.denseCandidateCount,
        ...(ranking.vectorRefreshFallbackCount === 0
          ? {}
          : { vectorRefreshFallbackCount: ranking.vectorRefreshFallbackCount }),
        lexicalCandidateCount: diagnostics.lexicalCandidateCount,
        fusedCandidateCount: diagnostics.fusedCandidateCount,
        lexicalOrFallbackUsed: diagnostics.lexicalOrFallbackUsed,
        lexicalPartialCoverageCount: diagnostics.lexicalPartialCoverageCount,
        denseLeaderLiftCount: diagnostics.denseLeaderLiftCount,
        admittedPodCount: ranking.admittedPodCount,
        refusedPodCount: ranking.refusedPodCount,
        returnedPassageCount: ranking.returnedPassageCount,
        lexicalZeroCoverageCount: ranking.lexicalZeroCoverageCount,
        heldShareTieCount: ranking.heldShareTieCount,
        denseLeaderLiftWithheldCount: ranking.denseLeaderLiftWithheldCount,
        ...lexicalActivityFields(activity),
        ...(ranking.noEvidenceReason === undefined
          ? {}
          : { noEvidenceReason: ranking.noEvidenceReason }),
      },
    ),
  );
}

function lexicalActivityFields(activity: LexicalActivity): {
  readonly lexicalCountQueryCount: number;
  readonly weightedTermGroupCount: number;
  readonly excessiveGroupCount: number;
  readonly weighedPassageCount: number;
  readonly weightRaisedPassageCount: number;
  readonly exactTermPassageCount: number;
  readonly exactReadAtBoundCount: number;
  readonly rareExactTermCount: number;
  readonly failedLexicalPassCount: number;
  readonly lexicalFailureKind?: string;
} {
  return {
    lexicalCountQueryCount: activity.countQueries,
    weightedTermGroupCount: activity.weightedGroups,
    excessiveGroupCount: activity.excessiveGroupCounts,
    weighedPassageCount: activity.weighedPassages,
    weightRaisedPassageCount: activity.weightRaisedPassages,
    exactTermPassageCount: activity.exactTermPassages,
    exactReadAtBoundCount: activity.exactReadsAtBound,
    rareExactTermCount: activity.rareExactTerms,
    failedLexicalPassCount: activity.failedPasses,
    ...(activity.failureKind === undefined ? {} : { lexicalFailureKind: activity.failureKind }),
  };
}
