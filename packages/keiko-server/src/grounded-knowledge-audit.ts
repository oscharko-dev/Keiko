import type {
  KnowledgeCapsule,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
  RetrievalReference,
} from "@oscharko-dev/keiko-contracts";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import {
  createSqliteAuditSink,
  getCapsule,
  resolveScopeModelUsePolicy,
  type KnowledgeStore,
  type RetrievalResult,
} from "@oscharko-dev/keiko-local-knowledge";
import type { GatewayCallRequest, GatewayStreamChunk } from "@oscharko-dev/keiko-model-gateway";

interface CapsuleUsageSummary {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceIds: readonly KnowledgeSourceId[];
  readonly chunkIds: readonly string[];
  readonly referenceCount: number;
}

function summariseReferenceUsage(
  references: readonly RetrievalReference[],
): readonly CapsuleUsageSummary[] {
  const byCapsule = new Map<
    KnowledgeCapsuleId,
    { sourceIds: Set<KnowledgeSourceId>; chunkIds: Set<string>; referenceCount: number }
  >();
  for (const reference of references) {
    const current = byCapsule.get(reference.capsuleId) ?? {
      sourceIds: new Set<KnowledgeSourceId>(),
      chunkIds: new Set<string>(),
      referenceCount: 0,
    };
    current.sourceIds.add(reference.citation.sourceId);
    current.chunkIds.add(String(reference.chunkId));
    current.referenceCount += 1;
    byCapsule.set(reference.capsuleId, current);
  }
  return [...byCapsule.entries()]
    .sort(([a], [b]) => (String(a) < String(b) ? -1 : 1))
    .map(([capsuleId, value]) => ({
      capsuleId,
      sourceIds: [...value.sourceIds].sort((a, b) => (String(a) < String(b) ? -1 : 1)),
      chunkIds: [...value.chunkIds].sort((a, b) => a.localeCompare(b)),
      referenceCount: value.referenceCount,
    }));
}

function capsuleAllowsEvidencePersistence(capsule: KnowledgeCapsule | undefined): boolean {
  if (capsule === undefined) return false;
  return resolveScopeModelUsePolicy([capsule]).operations.evidencePersistence === "allow";
}

export function referenceAllowsEvidencePersistence(
  store: KnowledgeStore,
  reference: RetrievalReference,
): boolean {
  return capsuleAllowsEvidencePersistence(getCapsule(store, reference.capsuleId));
}

export function recordKnowledgeRetrieval(
  store: KnowledgeStore,
  capsules: readonly KnowledgeCapsule[],
  result: RetrievalResult,
): void {
  const sink = createSqliteAuditSink(store);
  const occurredAt = Date.now();
  const refused = new Set(result.diagnostics?.refusedCentralEmbeddingCapsuleIds);
  const usage = summariseReferenceUsage(result.references);
  const observed =
    usage.length === 0
      ? capsules.map((capsule) => ({
          capsuleId: capsule.id,
          sourceIds: capsule.sourceIds,
          chunkIds: [],
          referenceCount: 0,
        }))
      : usage;
  for (const entry of observed) {
    if (refused.has(entry.capsuleId)) continue;
    if (!capsuleAllowsEvidencePersistence(getCapsule(store, entry.capsuleId))) continue;
    sink.emit({
      kind: "retrieval-performed",
      ...entry,
      noEvidence: result.noEvidence,
      occurredAt,
    });
  }
}

/** Record the fitted context and confirm its dispatch once per synthesis prompt. */
export function beginKnowledgeContextAudit(
  store: KnowledgeStore,
  references: readonly RetrievalReference[],
  modelId: string,
): (() => void) | undefined {
  const usage = summariseReferenceUsage(references).filter(({ capsuleId }) =>
    capsuleAllowsEvidencePersistence(getCapsule(store, capsuleId)),
  );
  if (usage.length === 0) return undefined;
  const sink = createSqliteAuditSink(store);
  const assembledAt = Date.now();
  for (const entry of usage) {
    sink.emit({
      kind: "answer-context-assembled",
      ...entry,
      citationCount: entry.referenceCount,
      occurredAt: assembledAt,
    });
  }
  let recorded = false;
  return (): void => {
    if (recorded) return;
    recorded = true;
    const occurredAt = Date.now();
    for (const entry of usage) {
      if (!capsuleAllowsEvidencePersistence(getCapsule(store, entry.capsuleId))) continue;
      sink.emit({
        kind: "model-context-sent",
        ...entry,
        citationCount: entry.referenceCount,
        modelId,
        occurredAt,
      });
    }
  };
}

function observeProviderAttempt(
  request: GatewayCallRequest,
  recordDispatch: () => void,
): GatewayCallRequest {
  const admit = request.attemptAdmission;
  return {
    ...request,
    attemptAdmission: (input): ReturnType<NonNullable<GatewayCallRequest["attemptAdmission"]>> => {
      const reservation = admit?.(input);
      if (admit !== undefined && reservation === undefined) return undefined;
      return {
        maxOutputTokens: reservation?.maxOutputTokens,
        settle: (usage, dispatched, outputState): void => {
          if (dispatched) recordDispatch();
          reservation?.settle(usage, dispatched, outputState);
        },
      };
    },
  };
}

/** Keep observed sends when a later guard discards the response. */
export function withKnowledgeContextDispatchObservation(
  model: ModelPort,
  observeDispatch: (() => void) | undefined,
): ModelPort {
  if (observeDispatch === undefined) return model;
  const call: ModelPort["call"] = async (request, signal) => {
    let dispatched = false;
    const observed = observeProviderAttempt(request, () => {
      dispatched = true;
    });
    try {
      const response = await model.call(observed, signal);
      dispatched = true;
      return response;
    } finally {
      if (dispatched) observeDispatch();
    }
  };
  if (model.callStream === undefined) return { call };
  const stream = model.callStream.bind(model);
  return {
    call,
    callStream: async function* (request, signal): AsyncIterable<GatewayStreamChunk> {
      let dispatched = false;
      const observed = observeProviderAttempt(request, () => {
        dispatched = true;
      });
      try {
        for await (const chunk of stream(observed, signal)) {
          dispatched = true;
          yield chunk;
        }
      } finally {
        if (dispatched) observeDispatch();
      }
    },
  };
}
