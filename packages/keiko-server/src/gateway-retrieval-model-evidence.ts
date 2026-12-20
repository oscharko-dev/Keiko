import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { selectConfiguredModel, type GatewayConfig } from "@oscharko-dev/keiko-model-gateway";

import { newCorrelationId } from "./correlation.js";
import { modelIdEvidence } from "./observability/model-id-evidence.js";
import { processServerLogSink } from "./process-log-sink.js";

const RETRIEVAL_ROLES = ["embedding", "reranker"] as const;
const GATEWAY_RETRIEVAL_MODEL_CHANGED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.retrieval.model-changed",
  category: "gateway",
  owner: "keiko-server",
  emitter: "gateway-retrieval-model-evidence.logRetrievalModelChanges",
  fields: {
    role: { type: "string", dataClass: "closed-enum", required: true, values: RETRIEVAL_ROLES },
    previousModelIdDigest: { type: "string", dataClass: "digest", required: false, maxLength: 16 },
    nextModelIdDigest: { type: "string", dataClass: "digest", required: false, maxLength: 16 },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["central-retrieval-model-change-visibility"],
  proofIds: ["gateway.retrieval.model-changed.line"],
  releaseImpact: "patch",
});

function retrievalModelIds(
  config: GatewayConfig | undefined,
): Record<(typeof RETRIEVAL_ROLES)[number], string | undefined> {
  return {
    embedding:
      config === undefined ? undefined : selectConfiguredModel(config, { kind: "embedding" }),
    reranker: config?.reranker?.modelId,
  };
}

export function logRetrievalModelChanges(
  before: GatewayConfig | undefined,
  after: GatewayConfig | undefined,
  correlationId: string | undefined,
): void {
  const previous = retrievalModelIds(before);
  const next = retrievalModelIds(after);
  let correlation = correlationId;
  for (const role of RETRIEVAL_ROLES) {
    if (previous[role] === next[role]) continue;
    correlation ??= newCorrelationId();
    const previousModelIdDigest = modelIdEvidence(previous[role]).modelIdDigest;
    const nextModelIdDigest = modelIdEvidence(next[role]).modelIdDigest;
    processServerLogSink().write(
      activityLogEvent(
        GATEWAY_RETRIEVAL_MODEL_CHANGED_OPERATION,
        { level: "info", correlationId: correlation },
        {
          role,
          ...(previousModelIdDigest === undefined ? {} : { previousModelIdDigest }),
          ...(nextModelIdDigest === undefined ? {} : { nextModelIdDigest }),
        },
      ),
    );
  }
}
