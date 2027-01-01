import {
  requestOpenAIEmbedding,
  requestOpenAIEmbeddingBatch,
  type GatewayConfig,
  type ModelProviderConfig,
  type OpenAIEmbeddingAdapter,
  type OpenAIEmbeddingBatchRequest,
  type OpenAIEmbeddingRequest,
} from "@oscharko-dev/keiko-model-gateway";
import { correlationIdOrUnknown } from "./correlation.js";
import type { UiHandlerDeps } from "./deps.js";
import { gatewaySpendBudgetForEnv, reserveGatewaySpendForAttempt } from "./gateway-spend-budget.js";
import { processServerLogSink } from "./process-log-sink.js";

interface PodEmbeddingPorts {
  readonly env: UiHandlerDeps["env"];
  readonly config: GatewayConfig | undefined;
  readonly egress: ModelProviderConfig["egress"];
  readonly scalar: UiHandlerDeps["localKnowledgeEmbeddingRequest"];
  readonly batch: UiHandlerDeps["localKnowledgeEmbeddingBatchRequest"];
}

type EmbeddingRequest = OpenAIEmbeddingRequest | OpenAIEmbeddingBatchRequest;
type ReserveAttempt = NonNullable<OpenAIEmbeddingRequest["reserveAttempt"]>;

function admission(options: PodEmbeddingPorts, request: EmbeddingRequest): ReserveAttempt {
  const { modelId } = request;
  const capability = options.config?.capabilities?.find(
    (candidate) => candidate.kind === "embedding" && candidate.id === modelId,
  );
  const correlationId = correlationIdOrUnknown(request.logContext?.correlationId);
  return (count) => {
    const hold = reserveGatewaySpendForAttempt(
      options.env,
      capability,
      { modelId, messages: [], maxOutputTokens: 0 },
      correlationId,
      count,
    );
    if (hold === undefined) return undefined;
    return (tokens, dispatched): void => {
      const usage =
        tokens === undefined || capability === undefined
          ? undefined
          : {
              promptTokens: tokens,
              completionTokens: 0,
              requestId: correlationId,
              latencyMs: 0,
              costClass: capability.costClass,
            };
      hold.settle(usage, dispatched ? undefined : false);
    };
  };
}

async function sendEmbedding<Request extends EmbeddingRequest, Outcome>(
  options: PodEmbeddingPorts,
  send: (request: Request) => Promise<Outcome>,
  request: Request,
): Promise<Outcome> {
  if (gatewaySpendBudgetForEnv(options.env) === undefined) return send(request);
  const reserveAttempt = admission(options, request);
  if (options.scalar === undefined) return send({ ...request, reserveAttempt });
  // An injected transport represents one physical call and reports no usage.
  request.signal?.throwIfAborted();
  const settle = reserveAttempt("inputs" in request ? request.inputs.length : 1);
  // A test or host port may ignore cancellation. Its handoff is already chargeable.
  let settled = false;
  const finish = (): void => {
    if (settled) return;
    settled = true;
    settle?.(undefined, true);
  };
  request.signal?.addEventListener("abort", finish, { once: true });
  try {
    return await send(request);
  } finally {
    request.signal?.removeEventListener("abort", finish);
    finish();
  }
}

export function createPodEmbeddingAdapter(
  provider: ModelProviderConfig,
  options: PodEmbeddingPorts,
): OpenAIEmbeddingAdapter {
  const requestImpl = options.scalar ?? requestOpenAIEmbedding;
  const batchImpl = options.scalar === undefined ? requestOpenAIEmbeddingBatch : options.batch;
  const egress = provider.egress ?? options.egress;
  const providerCreds = {
    endpoint: provider.baseUrl,
    apiKey: provider.apiKey,
    ...(provider.apiKeyHeaderName !== undefined
      ? { apiKeyHeaderName: provider.apiKeyHeaderName }
      : {}),
    ...(egress !== undefined ? { egress } : {}),
  };
  // The provider timeout is the default. A probe may explicitly choose its own timeout.
  const requestDefaults = { timeoutMs: provider.timeoutMs, log: processServerLogSink() };
  return {
    ...providerCreds,
    request: (request) =>
      sendEmbedding(options, requestImpl, { ...requestDefaults, ...request, ...providerCreds }),
    // #189 GRD-004: the indexing batcher prefers this array-batch port when present, turning
    // up to batchSize per-chunk HTTPS round-trips into a single array call. Omitted when no
    // batch impl is wired (scalar-stub tests) so those keep the one-request-per-chunk path.
    ...(batchImpl !== undefined
      ? {
          requestBatch: (request: OpenAIEmbeddingBatchRequest) =>
            sendEmbedding(options, batchImpl, { ...requestDefaults, ...request, ...providerCreds }),
        }
      : {}),
  };
}
