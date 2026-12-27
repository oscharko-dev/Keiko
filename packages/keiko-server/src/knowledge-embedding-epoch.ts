import {
  readActiveCentralEmbeddingEpoch,
  type CentralEmbeddingModel,
  type KnowledgeStore,
} from "@oscharko-dev/keiko-local-knowledge";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import type { GatewayCallRequest, GatewayStreamChunk } from "@oscharko-dev/keiko-model-gateway";
import type { UiHandlerDeps } from "./deps.js";

export interface KnowledgeEmbeddingEpoch {
  readonly indexEpoch: number;
  readonly gatewayGeneration: number | undefined;
  readonly searchOptions: { readonly centralEmbeddingModel: CentralEmbeddingModel | undefined };
}

export function bindKnowledgeEvidenceEpoch(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  captured: KnowledgeEmbeddingEpoch,
): { readonly epoch: KnowledgeEmbeddingEpoch; readonly assertCurrent: () => void } {
  const epoch = deps.chatToolTurn?.knowledgeCitations?.bindEmbeddingEpoch?.(captured) ?? captured;
  const assertCurrent = (): void => {
    assertKnowledgeEmbeddingEpoch(deps, store, epoch);
  };
  assertCurrent();
  return { epoch, assertCurrent };
}

export function knowledgeEmbeddingEpochIsCurrent(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  epoch: KnowledgeEmbeddingEpoch,
): boolean {
  return (
    deps.gatewayConfig?.generation() === epoch.gatewayGeneration &&
    readActiveCentralEmbeddingEpoch(store) === epoch.indexEpoch
  );
}

export class KnowledgeEmbeddingEpochChanged extends Error {
  public readonly code = "GROUNDING_SCOPE_CHANGED";

  public constructor() {
    super(
      "The Knowledge Pods search model changed while the question was in progress. Ask again using the current indexes.",
    );
    this.name = "KnowledgeEmbeddingEpochChanged";
  }
}

export function assertKnowledgeEmbeddingEpoch(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  epoch: KnowledgeEmbeddingEpoch,
): void {
  if (!knowledgeEmbeddingEpochIsCurrent(deps, store, epoch)) {
    throw new KnowledgeEmbeddingEpochChanged();
  }
}

function guardedEvidenceRequest(
  request: GatewayCallRequest,
  assertCurrent: () => void,
): GatewayCallRequest {
  assertCurrent();
  const refresh = request.refreshAttemptMessages;
  return {
    ...request,
    // Preserve the earlier context projections, and check just before every physical send.
    refreshAttemptMessages: (messages): GatewayCallRequest["messages"] => {
      const current = refresh === undefined ? messages : refresh(messages);
      assertCurrent();
      return current;
    },
  };
}

export function withKnowledgeEvidenceEpoch(
  model: ModelPort,
  assertCurrent: (() => void) | undefined,
): ModelPort {
  if (assertCurrent === undefined) return model;
  const call: ModelPort["call"] = async (request, signal) => {
    try {
      return await model.call(guardedEvidenceRequest(request, assertCurrent), signal);
    } finally {
      assertCurrent();
    }
  };
  if (model.callStream === undefined) return { call };
  const stream = model.callStream.bind(model);
  return {
    call,
    callStream: async function* (request, signal): AsyncIterable<GatewayStreamChunk> {
      try {
        for await (const chunk of stream(guardedEvidenceRequest(request, assertCurrent), signal)) {
          yield chunk;
        }
      } finally {
        assertCurrent();
      }
    },
  };
}
