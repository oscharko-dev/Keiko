// One central embedding model answers every Knowledge Pod question (#4821). A pod whose index was
// built with another model lives in a different vector space: its scores cannot be compared with
// the central model's, and its question vector would have to come from a model the person no
// longer chose. Retrieval therefore refuses such a pod as a whole until it is re-indexed, and
// never mixes two embedding spaces in one answer.

import { createHash, randomUUID } from "node:crypto";
import type { EmbeddingModelIdentity, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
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

export interface CentralEmbeddingModel {
  readonly vectorDimensions?: EmbeddingModelIdentity["vectorDimensions"];
  readonly vectorMetric?: EmbeddingModelIdentity["vectorMetric"];
  readonly modelId: string;
  // The non-secret endpoint identity, `openai-compatible:<fingerprint>`, that new indexes store.
  readonly provider: string;
}

const FINGERPRINTED_PROVIDER_PREFIX = "openai-compatible:";

// Pods indexed before the endpoint fingerprint existed store a generic provider label. They stay
// comparable by model id alone; a fingerprinted label must name the same endpoint.
export function storedEmbeddingProviderMatches(
  storedProvider: string,
  configuredProvider: string,
): boolean {
  if (!storedProvider.startsWith(FINGERPRINTED_PROVIDER_PREFIX)) return true;
  return storedProvider === configuredProvider;
}

export function embeddingIdentityMatchesCentralModel(
  identity: CentralEmbeddingModel,
  central: CentralEmbeddingModel,
): boolean {
  return (
    identity.modelId === central.modelId &&
    (identity.vectorDimensions === undefined ||
      central.vectorDimensions === undefined ||
      identity.vectorDimensions === central.vectorDimensions) &&
    (identity.vectorMetric === undefined ||
      central.vectorMetric === undefined ||
      identity.vectorMetric === central.vectorMetric) &&
    storedEmbeddingProviderMatches(identity.provider, central.provider)
  );
}

// Publication and shadow reuse require exact identity, including a newly added fingerprint.
export function sameModelRef(left: CentralEmbeddingModel, right: CentralEmbeddingModel): boolean {
  return left.modelId === right.modelId && left.provider === right.provider;
}

// Whether two recorded models are one and the same as far as the store can tell. Either side can be a
// record from before the endpoint fingerprint existed, which names no endpoint to compare.
export function isSameCentralModel(
  left: CentralEmbeddingModel | undefined,
  right: CentralEmbeddingModel | undefined,
): boolean {
  if (left === undefined || right === undefined) return false;
  return (
    embeddingIdentityMatchesCentralModel(left, right) ||
    embeddingIdentityMatchesCentralModel(right, left)
  );
}

const CENTRAL_EMBEDDING_REFUSED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "search.central-embedding-refused",
  category: "search",
  owner: "keiko-local-knowledge",
  emitter: "retrieval/central-embedding-model.logCentralEmbeddingRefusals",
  fields: {
    capsuleIdDigest: { type: "string", dataClass: "digest", required: true, maxLength: 16 },
    refusalReason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["index-model-mismatch"],
    },
    refusedPodCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["central-embedding-index-mismatch"],
  proofIds: ["search.central-embedding-refused.line"],
  releaseImpact: "patch",
});

export function logCentralEmbeddingRefusals(
  logSink: KnowledgeLogSink | undefined,
  refused: readonly KnowledgeCapsuleId[],
  context: ModelGatewayLogContext | undefined,
): void {
  if (logSink === undefined || refused.length === 0) return;
  const correlationId = knowledgeLogCorrelationId(context?.correlationId ?? randomUUID());
  const parent = context?.parentCorrelationId;
  for (const id of refused) {
    emitKnowledgeLogEvent(
      logSink,
      activityLogEvent(
        CENTRAL_EMBEDDING_REFUSED,
        {
          level: "warn",
          errorKind: "validation-failed",
          correlationId,
          ...(parent === undefined
            ? {}
            : { parentCorrelationId: knowledgeLogCorrelationId(parent) }),
        },
        {
          capsuleIdDigest: createHash("sha256").update(String(id)).digest("hex").slice(0, 16),
          refusalReason: "index-model-mismatch",
          refusedPodCount: refused.length,
        },
      ),
    );
  }
}
