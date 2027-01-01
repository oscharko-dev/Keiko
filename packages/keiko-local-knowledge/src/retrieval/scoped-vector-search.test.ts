// Tests for the scoped vector search (Epic #189, Issue #199). Pins the load-bearing
// invariants:
//   * empty capsule → noEvidenceReason: "no-vectors"
//   * scope to capsule A only → never returns refs from capsule B
//   * composed scope (A + B) → returns refs from both, no global pool
//   * topK clamping and minScore filtering
//   * dim mismatch on adapter response → noEvidenceReason: "incompatible-embedding-identity"
//   * citation fields (pageNumber / sectionPath / characterStart / characterEnd) carry through

import { createHash } from "node:crypto";
import { StatementSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  CapsuleSetId,
  EmbeddingModelIdentity,
  KnowledgeCapsuleId,
  KnowledgePodModelUsePolicy,
  KnowledgeSourceId,
} from "@oscharko-dev/keiko-contracts";
import {
  KNOWLEDGE_POD_MODEL_USE_POLICY_SCHEMA_VERSION,
  sealedLocalPodModelUsePolicy,
  standardPodModelUsePolicy,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import type {
  OpenAIEmbeddingAdapter,
  OpenAIEmbeddingOutcome,
  OpenAIEmbeddingRequest,
} from "@oscharko-dev/keiko-model-gateway";

import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { updateCapsuleDetails } from "../capsule-lifecycle.js";
import type { ComposedRetrievalScope } from "../composition.js";
import type { KnowledgeLogEvent } from "../knowledge-log.js";
import { DEFAULT_EMBEDDING, freshStore, sampleSourceInput, secondConnection } from "../_support.js";
import { addSourceToCapsule } from "../source-lifecycle.js";
import {
  toScopeInput,
  type RetrievalScopeInput,
  type SearchOutcome,
} from "./scoped-vector-search.js";
import type { RetrievalEmbeddingLaneDiagnostics } from "./types.js";
import type { VectorIndexAdapter } from "./vector-index.js";
import { embeddingIdentityMatchesCentralModel } from "./central-embedding-model.js";
import { QWEN3_QUERY_INSTRUCTION_TASK } from "./embedding-query-shaping.js";
import {
  searchVectorsForScope,
  deterministicVector,
  questionAdapter,
  seedPod,
  scriptedAdapter,
  seedCapsuleWithVectors,
  type ParsedUnitWithoutDocId,
} from "./_support.js";
import { openKnowledgeStore, type KnowledgeStore } from "../store.js";

interface Fixture {
  readonly store: KnowledgeStore;
  readonly cleanup: () => void;
}

const LEGACY_EMBEDDING: EmbeddingModelIdentity = {
  provider: "openai",
  modelId: "text-embedding-3-small",
  vectorDimensions: 1536,
  vectorMetric: "cosine",
};

let fixture: Fixture | undefined;

beforeEach(() => {
  fixture = freshStore();
});

afterEach(() => {
  fixture?.cleanup();
  fixture = undefined;
});

function getFixture(): Fixture {
  if (fixture === undefined) throw new Error("fixture not initialised");
  return fixture;
}

function vectorBlob(first: number, second: number): Uint8Array {
  const vector = new Float32Array(DEFAULT_EMBEDDING.vectorDimensions);
  vector[0] = first;
  vector[1] = second;
  return new Uint8Array(vector.buffer.slice(0));
}

function isEmbeddingCapabilityProbe(input: string): boolean {
  return input === "ping" || input.startsWith("Keiko embedding space probe:");
}

function userEmbeddingInputs(inputs: readonly string[]): readonly string[] {
  return inputs.filter((input) => !isEmbeddingCapabilityProbe(input));
}

function fixedQueryVectorOutcome(
  req: { readonly input: string; readonly modelId: string },
  vector: Float32Array,
  dimensions: number = DEFAULT_EMBEDDING.vectorDimensions,
): OpenAIEmbeddingOutcome {
  return {
    ok: true,
    value: {
      vector: isEmbeddingCapabilityProbe(req.input)
        ? deterministicVector(req.input, dimensions)
        : vector,
      modelId: req.modelId,
    },
  };
}

function setCapsuleVector(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  blob: Uint8Array,
): void {
  store._internal.db
    .prepare("UPDATE vectors SET embedding = :embedding WHERE capsule_id = :capsule_id")
    .run({ embedding: blob, capsule_id: capsuleId });
}

function setChunkVector(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  chunkId: string,
  blob: Uint8Array,
): void {
  store._internal.db
    .prepare(
      "UPDATE vectors SET embedding = :embedding WHERE capsule_id = :capsule_id AND chunk_id = :chunk_id",
    )
    .run({ embedding: blob, capsule_id: capsuleId, chunk_id: chunkId });
}

function setChunkVectorAt(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  chunkId: string,
  blob: Uint8Array,
  createdAt: number,
): void {
  store._internal.db
    .prepare(
      [
        "UPDATE vectors",
        "SET embedding = :embedding, created_at = :created_at",
        "WHERE capsule_id = :capsule_id AND chunk_id = :chunk_id",
      ].join(" "),
    )
    .run({ embedding: blob, created_at: createdAt, capsule_id: capsuleId, chunk_id: chunkId });
}

function duplicateFirstVectorRows(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  copies: number,
  sourceId?: KnowledgeSourceId,
): void {
  const insert = store._internal.db.prepare(
    [
      "INSERT INTO vectors (",
      "  id, capsule_id, source_id, document_id, chunk_id, embedding,",
      "  embedding_model_provider, embedding_model_id, embedding_model_revision,",
      "  embedding_normalization, embedding_instruction_version, embedding_space_fingerprint,",
      "  embedding_dimensions_param, vector_dimensions, vector_metric, storage_reference, created_at",
      ")",
      "SELECT :id, capsule_id, source_id, document_id, chunk_id, embedding,",
      "  embedding_model_provider, embedding_model_id, embedding_model_revision,",
      "  embedding_normalization, embedding_instruction_version, embedding_space_fingerprint,",
      "  embedding_dimensions_param, vector_dimensions, vector_metric, :storage_reference,",
      "  created_at + :offset",
      "FROM vectors",
      "WHERE capsule_id = :capsule_id AND (:source_id IS NULL OR source_id = :source_id)",
      "ORDER BY id ASC",
      "LIMIT 1",
    ].join(" "),
  );
  for (let i = 0; i < copies; i += 1) {
    insert.run({
      id: `vec:${String(capsuleId)}:duplicate:${String(i)}`,
      capsule_id: String(capsuleId),
      source_id: sourceId === undefined ? null : String(sourceId),
      storage_reference: `duplicate-${String(i)}`,
      offset: i + 1,
    });
  }
}

describe("searchVectorsForScope — empty capsule", () => {
  it("returns noEvidenceReason 'no-vectors' when the capsule has zero vectors", async () => {
    const { store } = getFixture();
    // Create the capsule + source + document but DO NOT embed any chunks. We do this by
    // bypassing the seedCapsuleWithVectors helper and using its lower-level pieces.
    const { createCapsule } = await import("../capsule-lifecycle.js");
    const { addSourceToCapsule } = await import("../source-lifecycle.js");
    const { sampleCapsuleInput, sampleSourceInput } = await import("../_support.js");
    createCapsule(store, sampleCapsuleInput({ id: "cap-empty" as KnowledgeCapsuleId }));
    addSourceToCapsule(store, "cap-empty" as KnowledgeCapsuleId, sampleSourceInput("src-empty"));

    const scope: RetrievalScopeInput = { capsuleIds: ["cap-empty" as KnowledgeCapsuleId] };
    const outcome = await searchVectorsForScope(store, scriptedAdapter(), scope, "query", {
      topK: 10,
    });
    expect(outcome.references).toHaveLength(0);
    expect(outcome.noEvidenceReason).toBe("no-vectors");
  });
});

describe("searchVectorsForScope — single capsule", () => {
  it("returns ONLY capsule A's references when scope is capsule A", async () => {
    const { store } = getFixture();
    const a = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-a",
      sourceId: "src-a",
      documentId: "doc-a",
      text:
        "alpha alpha alpha beta beta beta gamma gamma gamma delta delta delta " +
        "epsilon epsilon epsilon zeta zeta zeta eta eta eta theta theta theta",
    });
    const b = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-b",
      sourceId: "src-b",
      documentId: "doc-b",
      text:
        "iota iota iota kappa kappa kappa lambda lambda lambda mu mu mu " +
        "nu nu nu xi xi xi omicron omicron omicron pi pi pi",
    });

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: [a.capsuleId] },
      "query",
      { topK: 10 },
    );
    expect(outcome.references.length).toBeGreaterThan(0);
    for (const ref of outcome.references) {
      expect(String(ref.capsuleId)).toBe("cap-a");
      expect(String(ref.citation.capsuleId)).toBe("cap-a");
    }
    // Sanity: capsule B's chunks were seeded but never surface in capsule-A scope.
    expect(b.chunkIds.length).toBeGreaterThan(0);
  });

  it("returns references in score-descending order", async () => {
    const { store } = getFixture();
    await seedCapsuleWithVectors(store, { capsuleId: "cap-a" });
    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: ["cap-a" as KnowledgeCapsuleId] },
      "query",
      { topK: 10 },
    );
    expect(outcome.references.length).toBeGreaterThan(1);
    for (let i = 1; i < outcome.references.length; i += 1) {
      const prev = outcome.references[i - 1];
      const curr = outcome.references[i];
      if (prev === undefined || curr === undefined) throw new Error("unreachable");
      expect(prev.score).toBeGreaterThanOrEqual(curr.score);
    }
  });

  it("restricts references to the optional source filter", async () => {
    const { store } = getFixture();
    const seededA = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-a",
      sourceId: "src-a",
      documentId: "doc-a",
      contentHash: "a".repeat(64),
      text: "alpha alpha alpha beta beta beta gamma gamma gamma delta delta delta",
    });
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-a",
      sourceId: "src-b",
      documentId: "doc-b",
      contentHash: "b".repeat(64),
      text: "iota iota iota kappa kappa kappa lambda lambda lambda mu mu mu",
      unitId: "unit-cap-a-src-b",
      skipCapsule: true,
    });

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: [seededA.capsuleId], sourceFilter: [seededA.sourceId] },
      "query",
      { topK: 50 },
    );

    expect(outcome.references.length).toBeGreaterThan(0);
    expect(new Set(outcome.references.map((ref) => String(ref.citation.sourceId)))).toEqual(
      new Set(["src-a"]),
    );
  });
});

describe("searchVectorsForScope — composed capsule set", () => {
  it("returns references from both capsules when scope spans A and B", async () => {
    const { store } = getFixture();
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-a",
      sourceId: "src-a",
      documentId: "doc-a",
      text: "alpha alpha alpha beta beta beta gamma gamma gamma delta delta delta",
    });
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-b",
      sourceId: "src-b",
      documentId: "doc-b",
      text: "epsilon epsilon epsilon zeta zeta zeta eta eta eta theta theta theta",
    });
    const scope: RetrievalScopeInput = {
      capsuleIds: ["cap-a" as KnowledgeCapsuleId, "cap-b" as KnowledgeCapsuleId],
    };
    const outcome = await searchVectorsForScope(store, scriptedAdapter(), scope, "query", {
      topK: 20,
    });
    const capsuleIds = new Set(outcome.references.map((r) => String(r.capsuleId)));
    expect(capsuleIds.has("cap-a")).toBe(true);
    expect(capsuleIds.has("cap-b")).toBe(true);
  });

  it("gates each member independently: a sealed member's model is never embedded", async () => {
    const { store } = getFixture();
    // Distinct model ids put the sealed and standard members in separate lanes, so every
    // provider call names the member it belongs to and per-member gating is observable.
    const sealedIdentity: EmbeddingModelIdentity = {
      ...DEFAULT_EMBEDDING,
      modelId: "model-sealed",
    };
    const standardIdentity: EmbeddingModelIdentity = {
      ...DEFAULT_EMBEDDING,
      modelId: "model-standard",
    };
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-sealed",
      sourceId: "src-sealed",
      documentId: "doc-sealed",
      identity: sealedIdentity,
      modelUsePolicy: sealedLocalPodModelUsePolicy(),
      text: "alpha alpha alpha beta beta beta gamma gamma gamma",
    });
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-standard",
      sourceId: "src-standard",
      documentId: "doc-standard",
      identity: standardIdentity,
      modelUsePolicy: standardPodModelUsePolicy(),
      text: "epsilon epsilon epsilon zeta zeta zeta eta eta eta",
    });
    const embeddedModelIds: string[] = [];
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome => {
        embeddedModelIds.push(req.modelId);
        return {
          ok: true,
          value: { vector: deterministicVector(req.input, 1536), modelId: req.modelId },
        };
      },
    });
    const scope: RetrievalScopeInput = {
      capsuleIds: ["cap-sealed" as KnowledgeCapsuleId, "cap-standard" as KnowledgeCapsuleId],
    };

    const outcome = await searchVectorsForScope(store, adapter, scope, "query", { topK: 20 });

    expect(embeddedModelIds).not.toContain("model-sealed");
    expect(embeddedModelIds).toContain("model-standard");
    const refCapsuleIds = new Set(outcome.references.map((r) => String(r.capsuleId)));
    expect(refCapsuleIds.has("cap-standard")).toBe(true);
    expect(refCapsuleIds.has("cap-sealed")).toBe(false);
    const laneStatuses = (outcome.diagnostics.embeddingLanes ?? []).map((lane) => lane.status);
    expect(laneStatuses).toContain("policy-denied");
    expect(laneStatuses).toContain("searched");
  });

  // Regression for #2011 audit finding: a sealed pod's dense lane is policy-gated
  // (`isExternalEmbeddingAllowed`), but the lexical/BM25 lane read raw FTS rows with no
  // policy check at all. A query that lexically matches the sealed content (rather than
  // the fixture's deliberately-disjoint governance query) returned the chunk as a normal
  // reference. Before the fix this test fails with `referenceCount > 0` and
  // `noEvidenceReason` unset.
  it("denies the lexical lane too: a sealed capsule cannot leak via a lexically-matching query", async () => {
    const { store } = getFixture();
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-sealed",
      sourceId: "src-sealed",
      documentId: "doc-sealed",
      modelUsePolicy: sealedLocalPodModelUsePolicy(),
      text: "restricted compliance dossier body retained inside the sealed capsule",
      // A single full-text chunk, matching how `readFtsCandidatesForCapsule` is exercised
      // elsewhere in this file — the default small chunking would split the phrase across
      // multiple 2-token chunks and mask the lexical match this test needs.
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const scope: RetrievalScopeInput = { capsuleIds: ["cap-sealed" as KnowledgeCapsuleId] };

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      scope,
      // Exact lexical overlap with the seeded text — the dense lane is denied by policy,
      // so the only route to the chunk is the (previously ungated) lexical lane.
      "restricted compliance dossier body",
      { topK: 20 },
    );

    expect(outcome.references).toHaveLength(0);
    expect(outcome.noEvidenceReason).toBe("policy-denied");
  });

  // Regression for AUDIT-E1819-002: only the two exported preset helpers
  // (sealedLocalPodModelUsePolicy/standardPodModelUsePolicy) were used as enforcement-level
  // fixtures. A hand-built `custom` policy that partially denies (dense lane) while partially
  // allowing (lexical lane) exercises the same per-operation composition the contract-layer
  // tests already cover, but end-to-end through actual retrieval.
  it("enforces a custom policy's per-operation decisions end-to-end: dense lane denied, lexical lane allowed", async () => {
    const { store } = getFixture();
    const customPolicy: KnowledgePodModelUsePolicy = {
      schemaVersion: KNOWLEDGE_POD_MODEL_USE_POLICY_SCHEMA_VERSION,
      mode: "custom",
      operations: {
        externalEmbeddings: "deny",
        localEmbeddings: "allow",
        externalReranking: "deny",
        localReranking: "allow",
        answerSynthesis: "deny",
        rawContentRelease: "allow",
        evidencePersistence: "allow",
      },
    };
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-custom",
      sourceId: "src-custom",
      documentId: "doc-custom",
      modelUsePolicy: customPolicy,
      text: "custom policy retrieval evidence body retained inside the pod",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const scope: RetrievalScopeInput = { capsuleIds: ["cap-custom" as KnowledgeCapsuleId] };

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      scope,
      "custom policy retrieval evidence body",
      { topK: 20 },
    );

    // Dense lane is policy-denied (externalEmbeddings: "deny") ...
    const laneStatuses = (outcome.diagnostics.embeddingLanes ?? []).map((lane) => lane.status);
    expect(laneStatuses).toContain("policy-denied");
    // ... but the lexical lane is allowed (rawContentRelease: "allow") and still returns the
    // seeded chunk, so the resolved custom policy composes correctly per-operation instead of
    // collapsing to an all-or-nothing sealed/standard behavior.
    expect(outcome.references.length).toBeGreaterThan(0);
    expect(outcome.noEvidenceReason).toBeUndefined();
  });

  it("preserves configured gateway egress on the actual query embedding request", async () => {
    const { store } = getFixture();
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-egress",
      sourceId: "src-egress",
      documentId: "doc-egress",
      text: "alpha beta gamma delta",
      modelUsePolicy: standardPodModelUsePolicy(),
    });
    const egress = { allowPrivateNetwork: true } as const;
    const requests: OpenAIEmbeddingRequest[] = [];
    const base = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(req, deterministicVector(req.input, 1536)),
    });
    const adapter: OpenAIEmbeddingAdapter = {
      ...base,
      egress,
      request: async (req): Promise<OpenAIEmbeddingOutcome> => {
        requests.push(req);
        return base.request(req);
      },
    };

    await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: ["cap-egress" as KnowledgeCapsuleId] },
      "query requiring egress policy",
      { topK: 1 },
    );

    const queryRequest = requests.find((req) => !isEmbeddingCapabilityProbe(req.input));
    expect(queryRequest).toBeDefined();
    expect(queryRequest?.egress).toBe(egress);
  });

  it("reuses a cached query embedding on a repeated request instead of re-embedding", async () => {
    // GEN-PERF-LK-002 added a cross-request LRU keyed by (identity, query). A cache hit must
    // skip both the capability-probe preflight and the actual embedding call on the second
    // identical request against the same adapter instance.
    const { store } = getFixture();
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-embed-cache",
      sourceId: "src-embed-cache",
      documentId: "doc-embed-cache",
      text: "alpha beta gamma delta",
      modelUsePolicy: standardPodModelUsePolicy(),
    });
    const requests: OpenAIEmbeddingRequest[] = [];
    const base = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(req, deterministicVector(req.input, 1536)),
    });
    const adapter: OpenAIEmbeddingAdapter = {
      ...base,
      request: async (req): Promise<OpenAIEmbeddingOutcome> => {
        requests.push(req);
        return base.request(req);
      },
    };
    const scope = { capsuleIds: ["cap-embed-cache" as KnowledgeCapsuleId] };

    await searchVectorsForScope(store, adapter, scope, "repeated cache query", { topK: 1 });
    const afterFirstCall = requests.length;
    await searchVectorsForScope(store, adapter, scope, "repeated cache query", { topK: 1 });

    expect(userEmbeddingInputs(requests.map((req) => req.input))).toHaveLength(1);
    // The second call must hit both the preflight TTL cache and the query-embedding LRU — no
    // new adapter calls of any kind (probe or embedding) beyond what the first call already made.
    expect(requests).toHaveLength(afterFirstCall);
  });

  it("keeps query-embedding caches isolated per adapter instance", async () => {
    // The LRU and preflight-TTL caches are scoped via WeakMap<adapter, ...>. Two distinct
    // adapter instances sharing the same embedding identity and query text must not leak a
    // cache entry between them — each probes and embeds independently.
    const { store } = getFixture();
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-embed-isolation",
      sourceId: "src-embed-isolation",
      documentId: "doc-embed-isolation",
      text: "alpha beta gamma delta",
      modelUsePolicy: standardPodModelUsePolicy(),
    });
    const scope = { capsuleIds: ["cap-embed-isolation" as KnowledgeCapsuleId] };
    const requestsA: OpenAIEmbeddingRequest[] = [];
    const requestsB: OpenAIEmbeddingRequest[] = [];
    function trackedAdapter(sink: OpenAIEmbeddingRequest[]): OpenAIEmbeddingAdapter {
      const base = scriptedAdapter({
        responder: (req): OpenAIEmbeddingOutcome =>
          fixedQueryVectorOutcome(req, deterministicVector(req.input, 1536)),
      });
      return {
        ...base,
        request: async (req): Promise<OpenAIEmbeddingOutcome> => {
          sink.push(req);
          return base.request(req);
        },
      };
    }

    await searchVectorsForScope(store, trackedAdapter(requestsA), scope, "shared isolation query", {
      topK: 1,
    });
    await searchVectorsForScope(store, trackedAdapter(requestsB), scope, "shared isolation query", {
      topK: 1,
    });

    expect(userEmbeddingInputs(requestsA.map((req) => req.input))).toHaveLength(1);
    expect(userEmbeddingInputs(requestsB.map((req) => req.input))).toHaveLength(1);
  });

  it("uses lane-local dense ranks before fusing incompatible raw score spaces", async () => {
    const { store } = getFixture();
    const identityA: EmbeddingModelIdentity = { ...DEFAULT_EMBEDDING, modelId: "model-a" };
    const identityB: EmbeddingModelIdentity = { ...DEFAULT_EMBEDDING, modelId: "model-b" };
    const seededA = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-lane-a",
      sourceId: "src-lane-a",
      documentId: "doc-lane-a",
      identity: identityA,
      text: "alpha beta gamma delta",
      chunkingOptions: { maxTokens: 2, minTokens: 0, overlapTokens: 0 },
    });
    const seededB = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-lane-b",
      sourceId: "src-lane-b",
      documentId: "doc-lane-b",
      identity: identityB,
      text: "epsilon zeta eta theta",
      chunkingOptions: { maxTokens: 2, minTokens: 0, overlapTokens: 0 },
    });
    const aChunk = seededA.chunkIds[0];
    const bFirst = seededB.chunkIds[0];
    const bSecond = seededB.chunkIds[1];
    if (aChunk === undefined || bFirst === undefined || bSecond === undefined) {
      throw new Error("expected seeded chunks");
    }
    store._internal.db
      .prepare("DELETE FROM chunk_lexical_index WHERE capsule_id IN (:a, :b)")
      .run({ a: String(seededA.capsuleId), b: String(seededB.capsuleId) });
    const indexed: VectorIndexAdapter = {
      searchCapsule: (request) =>
        Promise.resolve({
          ok: true,
          candidates:
            String(request.capsule.id) === "cap-lane-a"
              ? [
                  {
                    chunkId: String(aChunk),
                    capsuleId: request.capsule.id,
                    sourceId: seededA.sourceId,
                    score: 0.1,
                  },
                ]
              : [
                  {
                    chunkId: String(bFirst),
                    capsuleId: request.capsule.id,
                    sourceId: seededB.sourceId,
                    score: 0.99,
                  },
                  {
                    chunkId: String(bSecond),
                    capsuleId: request.capsule.id,
                    sourceId: seededB.sourceId,
                    score: 0.98,
                  },
                ],
          sawDimensionCompatible: true,
          sawIdentityIncompatible: false,
          diagnostics: {
            provider: "usearch",
            status: "available",
            indexName: "lane-local-test-index",
            vectorCount: 1,
          },
        }),
    };
    const embeddedModels: string[] = [];
    const embeddingAdapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome => {
        embeddedModels.push(req.modelId);
        return fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer));
      },
    });

    const outcome = await searchVectorsForScope(
      store,
      embeddingAdapter,
      { capsuleIds: [seededA.capsuleId, seededB.capsuleId] },
      "unmatched lane query",
      { topK: 2, vectorIndex: { adapter: indexed } },
    );

    expect(new Set(embeddedModels)).toEqual(new Set(["model-a", "model-b"]));
    expect(outcome.references).toHaveLength(2);
    expect(new Set(outcome.references.map((ref) => String(ref.capsuleId)))).toEqual(
      new Set(["cap-lane-a", "cap-lane-b"]),
    );
    expect(outcome.diagnostics.embeddingLaneCount).toBe(2);
    expect(outcome.diagnostics.embeddingLanes?.map((lane) => lane.status).sort()).toEqual([
      "searched",
      "searched",
    ]);
  });

  it("keeps hash-colliding display lane ids separate by canonical identity", async () => {
    const { store } = getFixture();
    const identityA: EmbeddingModelIdentity = {
      ...DEFAULT_EMBEDDING,
      modelId: "collision-v2-0ggkth5-1gkr",
    };
    const identityB: EmbeddingModelIdentity = {
      ...DEFAULT_EMBEDDING,
      modelId: "collision-v2-0tnnkid-2ruv",
    };
    const seededA = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-collision-a",
      sourceId: "src-collision-a",
      documentId: "doc-collision-a",
      identity: identityA,
      text: "alpha beta gamma delta",
      chunkingOptions: { maxTokens: 2, minTokens: 0, overlapTokens: 0 },
    });
    const seededB = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-collision-b",
      sourceId: "src-collision-b",
      documentId: "doc-collision-b",
      identity: identityB,
      text: "epsilon zeta eta theta",
      chunkingOptions: { maxTokens: 2, minTokens: 0, overlapTokens: 0 },
    });
    const aChunk = seededA.chunkIds[0];
    const bFirst = seededB.chunkIds[0];
    const bSecond = seededB.chunkIds[1];
    if (aChunk === undefined || bFirst === undefined || bSecond === undefined) {
      throw new Error("expected seeded chunks");
    }
    store._internal.db
      .prepare("DELETE FROM chunk_lexical_index WHERE capsule_id IN (:a, :b)")
      .run({ a: String(seededA.capsuleId), b: String(seededB.capsuleId) });
    const indexed: VectorIndexAdapter = {
      searchCapsule: (request) =>
        Promise.resolve({
          ok: true,
          candidates:
            String(request.capsule.id) === "cap-collision-a"
              ? [
                  {
                    chunkId: String(aChunk),
                    capsuleId: request.capsule.id,
                    sourceId: seededA.sourceId,
                    score: 0.1,
                  },
                ]
              : [
                  {
                    chunkId: String(bFirst),
                    capsuleId: request.capsule.id,
                    sourceId: seededB.sourceId,
                    score: 0.99,
                  },
                  {
                    chunkId: String(bSecond),
                    capsuleId: request.capsule.id,
                    sourceId: seededB.sourceId,
                    score: 0.98,
                  },
                ],
          sawDimensionCompatible: true,
          sawIdentityIncompatible: false,
          diagnostics: {
            provider: "usearch",
            status: "available",
            indexName: "hash-collision-test-index",
            vectorCount: 1,
          },
        }),
    };
    const embeddingAdapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const outcome = await searchVectorsForScope(
      store,
      embeddingAdapter,
      { capsuleIds: [seededA.capsuleId, seededB.capsuleId] },
      "hash collision lane query",
      { topK: 2, vectorIndex: { adapter: indexed } },
    );

    expect(outcome.diagnostics.embeddingLaneCount).toBe(2);
    expect(new Set(outcome.diagnostics.embeddingLanes?.map((lane) => lane.laneId))).toEqual(
      new Set(["embedding-lane-2d25d069"]),
    );
    expect(new Set(outcome.references.map((ref) => String(ref.capsuleId)))).toEqual(
      new Set(["cap-collision-a", "cap-collision-b"]),
    );
  });

  it("breaks a full cross-lane RRF tie deterministically and stably by chunk id", async () => {
    const { store } = getFixture();
    const identityA: EmbeddingModelIdentity = { ...DEFAULT_EMBEDDING, modelId: "tie-model-a" };
    const identityB: EmbeddingModelIdentity = { ...DEFAULT_EMBEDDING, modelId: "tie-model-b" };
    const seededA = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-tie-a",
      sourceId: "src-tie-a",
      documentId: "doc-tie-a",
      identity: identityA,
      text: "governed lane evidence alpha",
      chunkingOptions: { maxTokens: 64, minTokens: 0, overlapTokens: 0 },
    });
    const seededB = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-tie-b",
      sourceId: "src-tie-b",
      documentId: "doc-tie-b",
      identity: identityB,
      text: "governed lane evidence beta",
      chunkingOptions: { maxTokens: 64, minTokens: 0, overlapTokens: 0 },
    });
    const aChunk = seededA.chunkIds[0];
    const bChunk = seededB.chunkIds[0];
    if (aChunk === undefined || bChunk === undefined) {
      throw new Error("expected seeded chunks");
    }
    // Drop lexical rows so only the two dense lanes fuse — each contributes a single rank-1
    // candidate, so both chunks receive exactly rrf(1) and the fused scores are equal. Ordering is
    // therefore decided purely by the total-order tiebreak in fusedScoreDesc (chunk id), and must
    // be identical run-to-run.
    store._internal.db
      .prepare("DELETE FROM chunk_lexical_index WHERE capsule_id IN (:a, :b)")
      .run({ a: String(seededA.capsuleId), b: String(seededB.capsuleId) });
    const denseScore = 0.5;
    const indexed: VectorIndexAdapter = {
      searchCapsule: (request) =>
        Promise.resolve({
          ok: true,
          candidates:
            String(request.capsule.id) === "cap-tie-a"
              ? [
                  {
                    chunkId: String(aChunk),
                    capsuleId: request.capsule.id,
                    sourceId: seededA.sourceId,
                    score: denseScore,
                  },
                ]
              : [
                  {
                    chunkId: String(bChunk),
                    capsuleId: request.capsule.id,
                    sourceId: seededB.sourceId,
                    score: denseScore,
                  },
                ],
          sawDimensionCompatible: true,
          sawIdentityIncompatible: false,
          diagnostics: {
            provider: "usearch",
            status: "available",
            indexName: "tie-break-test-index",
            vectorCount: 1,
          },
        }),
    };
    const embeddingAdapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const run = async (): Promise<readonly string[]> => {
      const outcome = await searchVectorsForScope(
        store,
        embeddingAdapter,
        { capsuleIds: [seededA.capsuleId, seededB.capsuleId] },
        "tie-break lane query",
        { topK: 2, vectorIndex: { adapter: indexed } },
      );
      expect(outcome.references).toHaveLength(2);
      // A genuine full tie: both survivors carry the same fused RRF score.
      expect(outcome.references[0]?.score).toBe(outcome.references[1]?.score);
      return outcome.references.map((ref) => String(ref.chunkId));
    };

    const first = await run();
    const second = await run();
    const chunkIdAscending = [...first].sort((left, right) => left.localeCompare(right));
    expect(first).toEqual(chunkIdAscending);
    expect(second).toEqual(first);
  });
});

describe("searchVectorsForScope — decoded vector cache", () => {
  it("uses a covering vector stamp when the Pod has no unpublished index", async () => {
    const { store } = getFixture();
    const { capsuleId } = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-covering-stamp",
      text: "alpha beta gamma delta",
    });
    const db = store._internal.db;
    const prepared = vi.spyOn(db, "prepare");
    try {
      const result = await searchVectorsForScope(
        store,
        scriptedAdapter(),
        { capsuleIds: [capsuleId] },
        "unmatched covering probe",
        { topK: 1 },
      );
      expect(result.references).toHaveLength(1);
      const stamp = prepared.mock.calls
        .map(([sql]) => sql)
        .find((sql) => sql.includes("COUNT(*)") && sql.includes("MAX(created_at)"));
      if (stamp === undefined)
        throw new Error("The in-process search did not query its cache stamp.");
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${stamp}`).all({ capsule_id: capsuleId });
      expect(plan.map((row) => row.detail)).toEqual(
        expect.arrayContaining([
          expect.stringContaining("COVERING INDEX idx_vectors_capsule_created"),
        ]),
      );
    } finally {
      prepared.mockRestore();
    }
  });

  it("invalidates cached decoded vectors when a reindex changes the vector stamp", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-cache",
      text: "alpha beta gamma delta",
      chunkingOptions: { maxTokens: 2, minTokens: 0, overlapTokens: 0 },
    });
    const firstChunk = seeded.chunkIds[0];
    const secondChunk = seeded.chunkIds[1];
    if (firstChunk === undefined || secondChunk === undefined) {
      throw new Error("expected two seeded chunks");
    }
    const capsuleId = seeded.capsuleId;
    setChunkVectorAt(store, capsuleId, String(firstChunk), vectorBlob(1, 0), 1_700_000_000_100);
    setChunkVectorAt(store, capsuleId, String(secondChunk), vectorBlob(0, 1), 1_700_000_000_100);
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const beforeReindex = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [capsuleId] },
      "cache probe",
      { topK: 1 },
    );
    expect(String(beforeReindex.references[0]?.chunkId)).toBe(String(firstChunk));

    setChunkVectorAt(store, capsuleId, String(firstChunk), vectorBlob(0, 1), 1_700_000_000_200);
    setChunkVectorAt(store, capsuleId, String(secondChunk), vectorBlob(1, 0), 1_700_000_000_200);

    const afterReindex = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [capsuleId] },
      "cache probe",
      { topK: 1 },
    );
    expect(String(afterReindex.references[0]?.chunkId)).toBe(String(secondChunk));
  });
});

describe("searchVectorsForScope — vector index adapter", () => {
  it("uses an available vector index adapter for dense candidates", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-indexed",
      text: "alpha beta gamma delta",
      chunkingOptions: { maxTokens: 2, minTokens: 0, overlapTokens: 0 },
    });
    const firstChunk = seeded.chunkIds[0];
    const secondChunk = seeded.chunkIds[1];
    if (firstChunk === undefined || secondChunk === undefined) {
      throw new Error("expected two seeded chunks");
    }
    const calls: string[] = [];
    const adapter: VectorIndexAdapter = {
      searchCapsule: (request) => {
        calls.push(String(request.capsule.id));
        return Promise.resolve({
          ok: true,
          candidates: [
            {
              chunkId: String(secondChunk),
              capsuleId: request.capsule.id,
              sourceId: seeded.sourceId,
              score: 0.99,
            },
          ],
          sawDimensionCompatible: true,
          sawIdentityIncompatible: false,
          diagnostics: {
            provider: "usearch",
            status: "available",
            indexName: "fake-test-index",
            vectorCount: 1,
          },
        });
      },
    };

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: [seeded.capsuleId] },
      "unmatched indexed query",
      { topK: 1, vectorIndex: { adapter } },
    );

    expect(calls).toEqual(["cap-indexed"]);
    expect(String(outcome.references[0]?.chunkId)).toBe(String(secondChunk));
    expect(outcome.diagnostics.vectorIndex).toMatchObject({
      provider: "usearch",
      status: "available",
      indexName: "fake-test-index",
    });
  });

  it("falls back to brute-force scoring when the vector index is unavailable", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-index-fallback",
      text: "alpha beta gamma delta",
      chunkingOptions: { maxTokens: 2, minTokens: 0, overlapTokens: 0 },
    });
    const firstChunk = seeded.chunkIds[0];
    const secondChunk = seeded.chunkIds[1];
    if (firstChunk === undefined || secondChunk === undefined) {
      throw new Error("expected two seeded chunks");
    }
    setChunkVector(store, seeded.capsuleId, String(firstChunk), vectorBlob(1, 0));
    setChunkVector(store, seeded.capsuleId, String(secondChunk), vectorBlob(0, 1));
    const embeddingAdapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer)),
    });
    const adapter: VectorIndexAdapter = {
      searchCapsule: () =>
        Promise.resolve({
          ok: false,
          candidates: [],
          sawDimensionCompatible: false,
          sawIdentityIncompatible: false,
          diagnostics: {
            provider: "usearch",
            status: "fallback-unavailable",
            reason: "runtime-unavailable",
            indexName: "fake-test-index",
          },
        }),
    };

    const outcome = await searchVectorsForScope(
      store,
      embeddingAdapter,
      { capsuleIds: [seeded.capsuleId] },
      "fallback query",
      { topK: 1, vectorIndex: { adapter } },
    );

    expect(String(outcome.references[0]?.chunkId)).toBe(String(firstChunk));
    expect(outcome.diagnostics.vectorIndex).toMatchObject({
      provider: "usearch",
      status: "fallback-unavailable",
      reason: "runtime-unavailable",
    });
  });

  it("rejects indexed candidates outside the active capsule/source scope", async () => {
    const { store } = getFixture();
    const seededA = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-index-scope",
      sourceId: "src-index-a",
      documentId: "doc-index-a",
      contentHash: "a".repeat(64),
      text: "alpha beta gamma delta",
      chunkingOptions: { maxTokens: 2, minTokens: 0, overlapTokens: 0 },
    });
    const seededB = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-index-scope",
      sourceId: "src-index-b",
      documentId: "doc-index-b",
      contentHash: "b".repeat(64),
      text: "epsilon zeta eta theta",
      unitId: "unit-cap-index-scope-b",
      chunkingOptions: { maxTokens: 2, minTokens: 0, overlapTokens: 0 },
      skipCapsule: true,
    });
    const allowedChunk = seededA.chunkIds[0];
    const disallowedChunk = seededB.chunkIds[0];
    if (allowedChunk === undefined || disallowedChunk === undefined) {
      throw new Error("expected seeded chunks");
    }
    const adapter: VectorIndexAdapter = {
      searchCapsule: (request) =>
        Promise.resolve({
          ok: true,
          candidates: [
            {
              chunkId: String(disallowedChunk),
              capsuleId: request.capsule.id,
              sourceId: seededB.sourceId,
              score: 1,
            },
            {
              chunkId: String(allowedChunk),
              capsuleId: request.capsule.id,
              sourceId: seededA.sourceId,
              score: 0.5,
            },
          ],
          sawDimensionCompatible: true,
          sawIdentityIncompatible: false,
          diagnostics: {
            provider: "usearch",
            status: "available",
            indexName: "fake-test-index",
            vectorCount: 2,
          },
        }),
    };

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: [seededA.capsuleId], sourceFilter: [seededA.sourceId] },
      "indexed scoped query",
      { topK: 2, vectorIndex: { adapter } },
    );

    expect(outcome.references).toHaveLength(1);
    expect(String(outcome.references[0]?.chunkId)).toBe(String(allowedChunk));
    expect(String(outcome.references[0]?.citation.sourceId)).toBe("src-index-a");
  });
});

describe("searchVectorsForScope — topK clamping", () => {
  it("honours an explicit topK override and never exceeds it", async () => {
    const { store } = getFixture();
    await seedCapsuleWithVectors(store, { capsuleId: "cap-a" });
    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: ["cap-a" as KnowledgeCapsuleId] },
      "query",
      { topK: 2 },
    );
    expect(outcome.references.length).toBeLessThanOrEqual(2);
  });
});

describe("searchVectorsForScope — minScore filtering", () => {
  it("excludes references with score below minScore", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-a",
      text: "alpha beta gamma delta epsilon zeta eta theta",
    });
    seeded.chunkIds.forEach((chunkId, index) => {
      setChunkVector(
        store,
        seeded.capsuleId,
        String(chunkId),
        index === 0 ? vectorBlob(1, 0) : vectorBlob(0, 1),
      );
    });
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer)),
    });
    const unfiltered = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: ["cap-a" as KnowledgeCapsuleId] },
      "unmatched-query",
      { topK: 50 },
    );
    expect(unfiltered.references.length).toBeGreaterThan(1);
    const filtered = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: ["cap-a" as KnowledgeCapsuleId] },
      "unmatched-query",
      { topK: 50, minScore: 0.9 },
    );
    expect(filtered.diagnostics.denseCandidateCount).toBeLessThan(
      unfiltered.diagnostics.denseCandidateCount,
    );
    expect(filtered.references).toHaveLength(1);
  });

  it("applies minScore only to dense candidates and still allows lexical BM25 matches", async () => {
    const { store } = getFixture();
    const dims = DEFAULT_EMBEDDING.vectorDimensions;
    const blob = (a: number, b: number): Uint8Array => {
      const v = new Float32Array(dims);
      v[0] = a;
      v[1] = b;
      return new Uint8Array(v.buffer.slice(0));
    };
    const seeded = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-a",
      text: "treasury ".repeat(40),
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    // Make every chunk vector ORTHOGONAL to the query vector (cosine ~ 0).
    for (const ch of seeded.chunkIds) {
      store._internal.db
        .prepare("UPDATE vectors SET embedding = :e WHERE capsule_id = :c AND chunk_id = :id")
        .run({ e: blob(0, 1), c: "cap-a", id: String(ch) });
    }
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(req, new Float32Array(blob(1, 0).buffer)),
    });
    const scope = { capsuleIds: ["cap-a" as KnowledgeCapsuleId] };

    const floored = await searchVectorsForScope(store, adapter, scope, "treasury", {
      topK: 50,
      minScore: 0.95,
    });
    expect(floored.references).toHaveLength(1);
    expect(floored.diagnostics.denseCandidateCount).toBe(0);
    expect(floored.diagnostics.lexicalCandidateCount).toBeGreaterThan(0);
    expect(floored.diagnostics.mode).toBe("lexical-only");

    const unfloored = await searchVectorsForScope(store, adapter, scope, "treasury", { topK: 50 });
    expect(unfloored.references.length).toBeGreaterThan(0);
  });
});

describe("searchVectorsForScope — embedding dim mismatch", () => {
  it("returns noEvidenceReason 'incompatible-embedding-identity' when adapter dim != capsule dim", async () => {
    const { store } = getFixture();
    const identity: EmbeddingModelIdentity = { ...DEFAULT_EMBEDDING, vectorDimensions: 16 };
    await seedCapsuleWithVectors(store, { capsuleId: "cap-a", identity });
    // Build an adapter that returns a *different* dim than the capsule pinned. This
    // simulates a re-bound model whose vector space drifted.
    const wrongDimAdapter = scriptedAdapter({
      identity,
      responder: (req): OpenAIEmbeddingOutcome => ({
        ok: true,
        value: {
          vector: deterministicVector(req.input, 8), // 8 ≠ 16
          modelId: identity.modelId,
        },
      }),
    });
    const outcome = await searchVectorsForScope(
      store,
      wrongDimAdapter,
      { capsuleIds: ["cap-a" as KnowledgeCapsuleId] },
      "query",
      { topK: 10 },
    );
    expect(outcome.references).toHaveLength(0);
    expect(outcome.noEvidenceReason).toBe("incompatible-embedding-identity");
  });
});

describe("searchVectorsForScope — hardened embedding identity", () => {
  it("keeps dense retrieval available on embedding-space fingerprint drift", async () => {
    const { store } = getFixture();
    const identity: EmbeddingModelIdentity = {
      ...DEFAULT_EMBEDDING,
      normalization: "l2",
      instructionVersion: "keiko-embedding-input-v1",
      embeddingSpaceFingerprint: "keiko-embedding-space-fingerprint-v1:aaaaaaaaaaaaaaaaaaaaaaaa",
    };
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-fingerprint",
      identity,
      text: "treasury controls treasury controls treasury controls",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const adapter = scriptedAdapter({
      identity,
      responder: (req): OpenAIEmbeddingOutcome => ({
        ok: true,
        value: {
          vector: deterministicVector(req.input, identity.vectorDimensions),
          modelId: identity.modelId,
        },
      }),
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: ["cap-fingerprint" as KnowledgeCapsuleId] },
      "treasury controls",
      { topK: 10 },
    );

    expect(outcome.references).toHaveLength(1);
    expect(outcome.embeddingDegraded).toBeUndefined();
    expect(outcome.noEvidenceReason).toBeUndefined();
    expect(outcome.diagnostics.mode).not.toBe("lexical-degraded");
    expect(outcome.diagnostics.embeddingLanes).toEqual([
      expect.objectContaining({
        capsuleIds: ["cap-fingerprint"],
        status: "searched",
        denseCandidateCount: 1,
      }),
    ]);
    expect(outcome.diagnostics.lexicalCandidateCount).toBeGreaterThan(0);
  });

  it("keeps available lanes when another embedding model is unavailable", async () => {
    const { store } = getFixture();
    const identityA: EmbeddingModelIdentity = { ...DEFAULT_EMBEDDING, modelId: "model-a" };
    const identityB: EmbeddingModelIdentity = { ...DEFAULT_EMBEDDING, modelId: "model-b" };
    const seededA = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-available-lane",
      sourceId: "src-available-lane",
      documentId: "doc-available-lane",
      identity: identityA,
      text: "treasury controls evidence",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const seededB = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-unavailable-lane",
      sourceId: "src-unavailable-lane",
      documentId: "doc-unavailable-lane",
      identity: identityB,
      text: "unavailable semantic lane",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    store._internal.db
      .prepare("DELETE FROM chunk_lexical_index WHERE capsule_id = :c")
      .run({ c: String(seededB.capsuleId) });
    const embeddingAdapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        req.modelId === "model-b"
          ? { ok: false, kind: "unsupported-model" }
          : {
              ok: true,
              value: {
                vector: deterministicVector(req.input, identityA.vectorDimensions),
                modelId: req.modelId,
              },
            },
    });

    const outcome = await searchVectorsForScope(
      store,
      embeddingAdapter,
      { capsuleIds: [seededA.capsuleId, seededB.capsuleId] },
      "treasury controls",
      { topK: 5 },
    );

    expect(outcome.references.length).toBeGreaterThan(0);
    expect(new Set(outcome.references.map((ref) => String(ref.capsuleId)))).toEqual(
      new Set(["cap-available-lane"]),
    );
    expect(outcome.embeddingDegraded).toBe(true);
    expect(outcome.diagnostics.embeddingLanes?.map((lane) => lane.status).sort()).toEqual([
      "embedding-failed",
      "searched",
    ]);
  });

  it("keeps same-model lanes searchable when their fingerprints differ", async () => {
    const { store } = getFixture();
    const compatibleIdentity = DEFAULT_EMBEDDING;
    const driftedIdentity: EmbeddingModelIdentity = {
      ...DEFAULT_EMBEDDING,
      embeddingSpaceFingerprint: "keiko-embedding-space-fingerprint-v1:bbbbbbbbbbbbbbbbbbbbbbbb",
    };
    const seededCompatible = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-compatible-same-model",
      sourceId: "src-compatible-same-model",
      documentId: "doc-compatible-same-model",
      identity: compatibleIdentity,
      text: "compatible semantic lane treasury evidence",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const seededDrifted = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-drifted-same-model",
      sourceId: "src-drifted-same-model",
      documentId: "doc-drifted-same-model",
      identity: driftedIdentity,
      text: "drifted semantic lane",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    store._internal.db
      .prepare("DELETE FROM chunk_lexical_index WHERE capsule_id = :c")
      .run({ c: String(seededDrifted.capsuleId) });
    const embeddingAdapter = scriptedAdapter({
      identity: compatibleIdentity,
      responder: (req): OpenAIEmbeddingOutcome => ({
        ok: true,
        value: {
          vector: deterministicVector(req.input, compatibleIdentity.vectorDimensions),
          modelId: req.modelId,
        },
      }),
    });

    const outcome = await searchVectorsForScope(
      store,
      embeddingAdapter,
      { capsuleIds: [seededCompatible.capsuleId, seededDrifted.capsuleId] },
      "treasury evidence",
      { topK: 5 },
    );

    expect(outcome.references.length).toBeGreaterThan(0);
    expect(new Set(outcome.references.map((ref) => String(ref.capsuleId)))).toEqual(
      new Set(["cap-compatible-same-model", "cap-drifted-same-model"]),
    );
    expect(outcome.embeddingDegraded).toBeUndefined();
    expect(outcome.noEvidenceReason).toBeUndefined();
    expect(outcome.diagnostics.embeddingLanes?.map((lane) => lane.status).sort()).toEqual([
      "searched",
      "searched",
    ]);
  });
});

describe("searchVectorsForScope — selective query transformation", () => {
  it("uses optional broad-query variants and keeps exact queries single-pass", async () => {
    const { store } = getFixture();
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-transform",
      text: "SOC2 access reviews quarterly control owner approval evidence",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const inputs: string[] = [];
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome => {
        inputs.push(req.input);
        return {
          ok: true,
          value: {
            vector: deterministicVector(req.input, DEFAULT_EMBEDDING.vectorDimensions),
            modelId: DEFAULT_EMBEDDING.modelId,
          },
        };
      },
    });
    const rewrites: string[] = [];
    const queryTransformer = {
      rewrite: ({ query }: { readonly query: string }): Promise<readonly string[]> => {
        rewrites.push(query);
        return Promise.resolve(["quarterly access review", "SOC2 control owner"]);
      },
    };

    await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: ["cap-transform" as KnowledgeCapsuleId] },
      "compare and summarize the quarterly access review controls for policy owners across teams",
      { topK: 5, queryTransformer },
    );
    expect(rewrites).toHaveLength(1);
    expect(new Set(userEmbeddingInputs(inputs)).size).toBeGreaterThan(1);

    inputs.length = 0;
    rewrites.length = 0;
    await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: ["cap-transform" as KnowledgeCapsuleId] },
      "SOC2-AC-3",
      { topK: 5, queryTransformer },
    );
    expect(rewrites).toHaveLength(0);
    expect(new Set(userEmbeddingInputs(inputs)).size).toBe(1);
  });
});

describe("searchVectorsForScope — query shaping", () => {
  it("sends the official Qwen3 query instruction prefix to the embedding adapter", async () => {
    const { store } = getFixture();
    const identity: EmbeddingModelIdentity = {
      ...DEFAULT_EMBEDDING,
      modelId: "Qwen3-Embedding-8B",
    };
    await seedCapsuleWithVectors(store, { capsuleId: "cap-qwen", identity });
    const inputs: string[] = [];
    const adapter = scriptedAdapter({
      identity,
      responder: (req): OpenAIEmbeddingOutcome => {
        inputs.push(req.input);
        return {
          ok: true,
          value: {
            vector: deterministicVector(req.input, identity.vectorDimensions),
            modelId: identity.modelId,
          },
        };
      },
    });

    await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: ["cap-qwen" as KnowledgeCapsuleId] },
      "Which policy mentions SOC2?",
      { topK: 1 },
    );

    expect(userEmbeddingInputs(inputs)[0]).toBe(
      `Instruct: ${QWEN3_QUERY_INSTRUCTION_TASK}\nQuery:Which policy mentions SOC2?`,
    );
  });

  it("leaves non-Qwen3 query text unchanged", async () => {
    const { store } = getFixture();
    await seedCapsuleWithVectors(store, { capsuleId: "cap-openai" });
    const inputs: string[] = [];
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome => {
        inputs.push(req.input);
        return {
          ok: true,
          value: {
            vector: deterministicVector(req.input, DEFAULT_EMBEDDING.vectorDimensions),
            modelId: DEFAULT_EMBEDDING.modelId,
          },
        };
      },
    });

    await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: ["cap-openai" as KnowledgeCapsuleId] },
      "Which policy mentions SOC2?",
      { topK: 1 },
    );

    expect(userEmbeddingInputs(inputs)[0]).toBe("Which policy mentions SOC2?");
  });
});

describe("searchVectorsForScope — citation fields", () => {
  it("populates pageNumber + characterStart + characterEnd on every reference (page unit)", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-a",
      unit: {
        kind: "page",
        pageNumber: 42,
        pageLabel: "xlii",
        characterStart: 100,
        characterEnd: 500,
      } satisfies ParsedUnitWithoutDocId,
      documentId: "doc-a",
      text: "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu",
    });
    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: ["cap-a" as KnowledgeCapsuleId] },
      "query",
      { topK: 10 },
    );
    expect(outcome.references.length).toBeGreaterThan(0);
    for (const ref of outcome.references) {
      const chunkRow = store._internal.db
        .prepare(
          "SELECT character_start, character_end FROM chunks WHERE capsule_id = :c AND id = :id",
        )
        .get({ c: String(seeded.capsuleId), id: String(ref.citation.chunkId) }) as
        { readonly character_start: number; readonly character_end: number } | undefined;
      expect(chunkRow).toBeDefined();
      expect(ref.citation.pageNumber).toBe(42);
      expect(ref.citation.pageLabel).toBe("xlii");
      expect(ref.citation.characterStart).toBe(chunkRow?.character_start);
      expect(ref.citation.characterEnd).toBe(chunkRow?.character_end);
      expect(ref.citation.characterStart).toBeGreaterThanOrEqual(100);
      expect(ref.citation.characterEnd).toBeLessThanOrEqual(500);
      expect(ref.citation.safeDisplayName).toBe("sample.txt");
    }
    expect(
      outcome.references.some(
        (ref) => ref.citation.characterStart !== 100 || ref.citation.characterEnd !== 500,
      ),
    ).toBe(true);
    expect(seeded.chunkIds.length).toBeGreaterThan(1);
  });

  it("populates sectionPath when the parsed unit is a section", async () => {
    const { store } = getFixture();
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-a",
      documentId: "doc-a",
      unit: {
        kind: "section",
        sectionPath: ["Chapter 1", "1.2 Risk Controls"],
        characterStart: 50,
        characterEnd: 200,
      } satisfies ParsedUnitWithoutDocId,
      text: "alpha beta gamma delta epsilon zeta eta theta",
    });
    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: ["cap-a" as KnowledgeCapsuleId] },
      "query",
      { topK: 5 },
    );
    expect(outcome.references.length).toBeGreaterThan(0);
    for (const ref of outcome.references) {
      expect(ref.citation.sectionPath).toEqual(["Chapter 1", "1.2 Risk Controls"]);
      expect(ref.citation.pageNumber).toBeUndefined();
    }
  });

  it("attaches a containing page hop for section chunks", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-a",
      documentId: "doc-a",
      unit: {
        kind: "section",
        sectionPath: ["Chapter 2", "Controls"],
        characterStart: 50,
        characterEnd: 200,
      } satisfies ParsedUnitWithoutDocId,
      text: "alpha beta gamma delta epsilon zeta eta theta",
    });
    store._internal.db
      .prepare(
        "INSERT INTO pages (capsule_id, document_id, page_number, page_label, character_start, character_end, bbox_x, bbox_y, bbox_w, bbox_h) VALUES (:c, :d, :n, :l, :s, :e, NULL, NULL, NULL, NULL)",
      )
      .run({
        c: seeded.capsuleId,
        d: seeded.documentId,
        n: 3,
        l: "iii",
        s: 40,
        e: 210,
      });

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: ["cap-a" as KnowledgeCapsuleId] },
      "query",
      { topK: 5 },
    );

    expect(outcome.references.length).toBeGreaterThan(0);
    for (const ref of outcome.references) {
      expect(ref.citation.sectionPath).toEqual(["Chapter 2", "Controls"]);
      expect(ref.citation.pageNumber).toBe(3);
      expect(ref.citation.pageLabel).toBe("iii");
    }
  });

  it("attaches the first overlapping page hop for section chunks that cross pages", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-a",
      documentId: "doc-a",
      unit: {
        kind: "section",
        sectionPath: ["Boundary"],
        characterStart: 80,
        characterEnd: 130,
      } satisfies ParsedUnitWithoutDocId,
      text: "x ".repeat(120),
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const insertPage = store._internal.db.prepare(
      "INSERT INTO pages (capsule_id, document_id, page_number, page_label, character_start, character_end, bbox_x, bbox_y, bbox_w, bbox_h) VALUES (:c, :d, :n, :l, :s, :e, NULL, NULL, NULL, NULL)",
    );
    insertPage.run({ c: seeded.capsuleId, d: seeded.documentId, n: 1, l: "1", s: 0, e: 100 });
    insertPage.run({ c: seeded.capsuleId, d: seeded.documentId, n: 2, l: "2", s: 101, e: 200 });

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: ["cap-a" as KnowledgeCapsuleId] },
      "query",
      { topK: 5 },
    );

    expect(outcome.references.length).toBeGreaterThan(0);
    expect(outcome.references[0]?.citation.pageNumber).toBe(1);
    expect(outcome.references[0]?.citation.pageLabel).toBe("1");
  });

  it("does not let empty placeholder pages claim a following text span", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-a",
      documentId: "doc-a",
      unit: {
        kind: "section",
        sectionPath: ["Body"],
        characterStart: 0,
        characterEnd: 50,
      } satisfies ParsedUnitWithoutDocId,
      text: "x ".repeat(60),
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const insertPage = store._internal.db.prepare(
      "INSERT INTO pages (capsule_id, document_id, page_number, page_label, character_start, character_end, bbox_x, bbox_y, bbox_w, bbox_h) VALUES (:c, :d, :n, :l, :s, :e, NULL, NULL, NULL, NULL)",
    );
    insertPage.run({ c: seeded.capsuleId, d: seeded.documentId, n: 1, l: "blank", s: 0, e: 0 });
    insertPage.run({ c: seeded.capsuleId, d: seeded.documentId, n: 2, l: "2", s: 0, e: 100 });

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: ["cap-a" as KnowledgeCapsuleId] },
      "query",
      { topK: 5 },
    );

    expect(outcome.references.length).toBeGreaterThan(0);
    expect(outcome.references[0]?.citation.pageNumber).toBe(2);
    expect(outcome.references[0]?.citation.pageLabel).toBe("2");
  });

  it("preserves jsonPointer for json-path citations", async () => {
    const { store } = getFixture();
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-a",
      documentId: "doc-json",
      safeDisplayName: "policy.json",
      unit: {
        kind: "json-path",
        jsonPointer: "/policy/title",
        characterStart: 0,
        characterEnd: 64,
      } satisfies ParsedUnitWithoutDocId,
      text: '{"policy":{"title":"Controls"}}',
    });

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: ["cap-a" as KnowledgeCapsuleId] },
      "policy title",
      { topK: 5 },
    );

    expect(outcome.references.length).toBeGreaterThan(0);
    for (const ref of outcome.references) {
      expect(ref.citation.safeDisplayName).toBe("policy.json");
      expect(ref.citation.jsonPointer).toBe("/policy/title");
    }
  });

  it("preserves tableName and rowIndex for csv-row citations", async () => {
    const { store } = getFixture();
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-a",
      documentId: "doc-csv",
      safeDisplayName: "scores.csv",
      unit: {
        kind: "csv-row",
        tableName: "scores",
        rowIndex: 2,
        characterStart: 0,
        characterEnd: 64,
      } satisfies ParsedUnitWithoutDocId,
      text: "name,score\nalpha,98\n",
    });

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: ["cap-a" as KnowledgeCapsuleId] },
      "scores row",
      { topK: 5 },
    );

    expect(outcome.references.length).toBeGreaterThan(0);
    for (const ref of outcome.references) {
      expect(ref.citation.safeDisplayName).toBe("scores.csv");
      expect(ref.citation.tableName).toBe("scores");
      expect(ref.citation.rowIndex).toBe(2);
    }
  });

  it("uses FTS BM25 chunk text when the query matches the indexed chunk", async () => {
    const { store } = getFixture();
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-a",
      sourceId: "src-a",
      documentId: "doc-a",
      safeDisplayName: "controls-handbook.docx",
      unit: {
        kind: "section",
        sectionPath: ["Policy", "Controls"],
        characterStart: 0,
        characterEnd: 120,
      } satisfies ParsedUnitWithoutDocId,
      text: "controls handbook alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-b",
      sourceId: "src-b",
      documentId: "doc-b",
      safeDisplayName: "glossary.txt",
      unit: {
        kind: "section",
        sectionPath: ["Glossary"],
        characterStart: 0,
        characterEnd: 120,
      } satisfies ParsedUnitWithoutDocId,
      text: "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu",
    });

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      {
        capsuleIds: ["cap-a" as KnowledgeCapsuleId, "cap-b" as KnowledgeCapsuleId],
      },
      "controls handbook",
      { topK: 2 },
    );
    expect(outcome.references[0]?.citation.safeDisplayName).toBe("controls-handbook.docx");
    expect(outcome.references[0]?.citation.sectionPath).toEqual(["Policy", "Controls"]);
    expect(outcome.diagnostics.mode).toBe("hybrid");
  });

  it("lets BM25 promote an oversampled candidate outside the raw vector topK", async () => {
    const { store } = getFixture();
    const fast = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-vector",
      sourceId: "src-vector",
      documentId: "doc-vector",
      safeDisplayName: "zeta.txt",
      unit: {
        kind: "section",
        sectionPath: ["Zeta"],
        characterStart: 0,
        characterEnd: 120,
      } satisfies ParsedUnitWithoutDocId,
      text: "zeta ".repeat(32),
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const metadata = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-metadata",
      sourceId: "src-metadata",
      documentId: "doc-metadata",
      safeDisplayName: "controls-handbook.docx",
      unit: {
        kind: "section",
        sectionPath: ["Policy", "Controls"],
        characterStart: 0,
        characterEnd: 120,
      } satisfies ParsedUnitWithoutDocId,
      text: "controls handbook ".repeat(16),
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    setCapsuleVector(store, fast.capsuleId, vectorBlob(1, 0));
    setCapsuleVector(store, metadata.capsuleId, vectorBlob(0.95, Math.sqrt(1 - 0.95 * 0.95)));
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [fast.capsuleId, metadata.capsuleId] },
      "controls handbook",
      { topK: 1 },
    );

    expect(outcome.references).toHaveLength(1);
    expect(outcome.references[0]?.citation.safeDisplayName).toBe("controls-handbook.docx");
    expect(outcome.references[0]?.score).toBeLessThan(1);
    expect(outcome.diagnostics.mode).toBe("hybrid");
  });

  it("uses chunk text to promote exact domain terms beyond pure vector order", async () => {
    const { store } = getFixture();
    const vectorOnlyText =
      "General agentic AI overview with orchestration planning and workflow automation. ".repeat(4);
    const exactText =
      "NVIDIA NeMo Retriever RAG connects enterprise content to retrieval augmented " +
      "generation. Nemotron reasoning models are discussed as a related NVIDIA capability.";
    const vectorOnly = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-vector",
      sourceId: "src-vector",
      documentId: "doc-vector",
      safeDisplayName: "general-agentic-ai.docx",
      unit: {
        kind: "section",
        sectionPath: ["Overview"],
        characterStart: 0,
        characterEnd: 220,
      } satisfies ParsedUnitWithoutDocId,
      text: vectorOnlyText,
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const exact = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-exact",
      sourceId: "src-exact",
      documentId: "doc-exact",
      safeDisplayName: "nvidia-notes.docx",
      unit: {
        kind: "section",
        sectionPath: ["Products"],
        characterStart: 0,
        characterEnd: 260,
      } satisfies ParsedUnitWithoutDocId,
      text: exactText,
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    store._internal.db
      .prepare(
        "INSERT OR REPLACE INTO document_texts (capsule_id, document_id, normalized_text) VALUES (:c, :d, :t)",
      )
      .run({
        c: String(vectorOnly.capsuleId),
        d: String(vectorOnly.documentId),
        t: vectorOnlyText,
      });
    store._internal.db
      .prepare(
        "INSERT OR REPLACE INTO document_texts (capsule_id, document_id, normalized_text) VALUES (:c, :d, :t)",
      )
      .run({ c: String(exact.capsuleId), d: String(exact.documentId), t: exactText });
    setCapsuleVector(store, vectorOnly.capsuleId, vectorBlob(1, 0));
    setCapsuleVector(store, exact.capsuleId, vectorBlob(0.96, Math.sqrt(1 - 0.96 * 0.96)));
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [vectorOnly.capsuleId, exact.capsuleId] },
      "NVIDIA NeMo Retriever RAG Nemotron",
      { topK: 1 },
    );

    expect(outcome.references).toHaveLength(1);
    expect(outcome.references[0]?.citation.safeDisplayName).toBe("nvidia-notes.docx");
    expect(outcome.references[0]?.score).toBeLessThan(1);
    expect(outcome.diagnostics.mode).toBe("hybrid");
  });

  it("preserves German umlauts in the FTS lexical leg instead of folding to ASCII", async () => {
    const { store } = getFixture();
    const ascii = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-ascii",
      sourceId: "src-ascii",
      documentId: "doc-ascii",
      safeDisplayName: "ascii-transfer.md",
      text: "Uberweisung Zahlungsziel im Exportprozess",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const umlaut = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-umlaut",
      sourceId: "src-umlaut",
      documentId: "doc-umlaut",
      safeDisplayName: "umlaut-transfer.md",
      text: "Überweisung Zahlungsziel im Exportprozess",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    setCapsuleVector(store, ascii.capsuleId, vectorBlob(1, 0));
    setCapsuleVector(store, umlaut.capsuleId, vectorBlob(0.95, Math.sqrt(1 - 0.95 * 0.95)));
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const exactUmlaut = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [ascii.capsuleId, umlaut.capsuleId] },
      "Überweisung Zahlungsziel",
      { topK: 1 },
    );
    expect(exactUmlaut.references[0]?.citation.safeDisplayName).toBe("umlaut-transfer.md");

    const asciiQuery = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [ascii.capsuleId, umlaut.capsuleId] },
      "Uberweisung Zahlungsziel",
      { topK: 1 },
    );
    expect(asciiQuery.references[0]?.citation.safeDisplayName).toBe("ascii-transfer.md");
  });

  it("adds light German stem variants for BM25 without folding umlauts", async () => {
    const { store } = getFixture();
    const general = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-general-de",
      sourceId: "src-general-de",
      documentId: "doc-general-de",
      safeDisplayName: "allgemein.md",
      text: "Allgemeine Prozessbeschreibung fuer Buchhaltung und Einkauf.",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const inflected = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-inflected-de",
      sourceId: "src-inflected-de",
      documentId: "doc-inflected-de",
      safeDisplayName: "richtlinien.md",
      text: "Richtlinien fuer Zahlungen und Freigaben im Monatsabschluss.",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    setCapsuleVector(store, general.capsuleId, vectorBlob(1, 0));
    setCapsuleVector(store, inflected.capsuleId, vectorBlob(0.95, Math.sqrt(1 - 0.95 * 0.95)));
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [general.capsuleId, inflected.capsuleId] },
      "Richtlinie Zahlung",
      { topK: 1 },
    );

    expect(outcome.references[0]?.citation.safeDisplayName).toBe("richtlinien.md");
    expect(outcome.diagnostics.lexicalCandidateCount).toBeGreaterThan(0);
  });

  it("uses chunk-indexed exact identifiers to recover code-like terms", async () => {
    const { store } = getFixture();
    const genericText = "General integration overview for connector deployments.".repeat(4);
    const contextualText =
      "Release ticket TS-999 belongs to the connector hardening rollout. " +
      "The implementation details are validated by the platform test matrix.";
    const generic = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-generic",
      sourceId: "src-generic",
      documentId: "doc-generic",
      safeDisplayName: "generic.txt",
      text: genericText,
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const contextual = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-contextual",
      sourceId: "src-contextual",
      documentId: "doc-contextual",
      safeDisplayName: "release-notes.txt",
      unit: {
        kind: "section",
        sectionPath: ["Implementation"],
        characterStart: 0,
        characterEnd: contextualText.length,
      } satisfies ParsedUnitWithoutDocId,
      text: contextualText,
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    setCapsuleVector(store, generic.capsuleId, vectorBlob(1, 0));
    setCapsuleVector(store, contextual.capsuleId, vectorBlob(0.95, Math.sqrt(1 - 0.95 * 0.95)));
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [generic.capsuleId, contextual.capsuleId] },
      "What changed in TS-999?",
      { topK: 1 },
    );

    expect(outcome.references).toHaveLength(1);
    expect(outcome.references[0]?.citation.safeDisplayName).toBe("release-notes.txt");
    expect(outcome.diagnostics.lexicalCandidateCount).toBeGreaterThan(0);
  });

  it("does not promote exact identifier near-collisions", async () => {
    const { store } = getFixture();
    const decoy = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-exact-boundary",
      sourceId: "src-exact-boundary",
      documentId: "doc-decoy-boundary",
      safeDisplayName: "adr-00360.txt",
      text: "ADR-00360 describes a separate deployment review and adjacent identifier policy.",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const target = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-exact-boundary",
      sourceId: "src-exact-boundary",
      documentId: "doc-target-boundary",
      safeDisplayName: "adr-0036.txt",
      text: "ADR-0036 documents the RRF hybrid retrieval evidence policy.",
      skipCapsule: true,
      skipSource: true,
      contentHash: "b".repeat(64),
      unitId: "unit-target-boundary",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const targetChunk = target.chunkIds[0];
    if (targetChunk === undefined) throw new Error("expected target chunk");
    setCapsuleVector(store, decoy.capsuleId, vectorBlob(1, 0));
    setChunkVector(store, target.capsuleId, targetChunk, vectorBlob(0.95, 0.3122499));

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: [decoy.capsuleId] },
      "ADR-0036",
      { topK: 1 },
    );

    expect(outcome.references[0]?.citation.safeDisplayName).toBe("adr-0036.txt");
    expect(outcome.diagnostics.lexicalCandidateCount).toBeGreaterThan(0);
  });

  it("uses exact lookup for short acronyms and one-token quoted phrases", async () => {
    const { store } = getFixture();
    const decoy = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-short-exact",
      sourceId: "src-short-exact",
      documentId: "doc-short-decoy",
      safeDisplayName: "general-platform.txt",
      text: "General platform rollout notes and unrelated review guidance.",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const target = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-short-exact",
      sourceId: "src-short-exact",
      documentId: "doc-short-target",
      safeDisplayName: "api-policy.txt",
      text: "The API policy requires a second reviewer before publication.",
      skipCapsule: true,
      skipSource: true,
      contentHash: "a".repeat(64),
      unitId: "unit-short-target",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const targetChunk = target.chunkIds[0];
    if (targetChunk === undefined) throw new Error("expected target chunk");
    setCapsuleVector(store, decoy.capsuleId, vectorBlob(1, 0));
    setChunkVector(store, target.capsuleId, targetChunk, vectorBlob(0.94, 0.3411747));

    const acronym = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: [decoy.capsuleId] },
      "API",
      { topK: 1 },
    );
    const quoted = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: [decoy.capsuleId] },
      '"policy"',
      { topK: 1 },
    );

    expect(acronym.references[0]?.citation.safeDisplayName).toBe("api-policy.txt");
    expect(quoted.references[0]?.citation.safeDisplayName).toBe("api-policy.txt");
    expect(quoted.diagnostics.strategy).toBe("exact");
  });

  // #4781: a full stop ends the sentence and is no part of its last word.
  describe("a query that ends its sentence", () => {
    const SCOPE = { capsuleIds: ["cap-sentence-end" as KnowledgeCapsuleId] };

    async function search(
      query: string,
      strategy?: "auto" | "exact" | "broad" | "balanced",
    ): ReturnType<typeof searchVectorsForScope> {
      // One query vector for every query, so only the keyword side can move a result.
      const adapter = scriptedAdapter({
        responder: () => ({
          ok: true,
          value: {
            vector: deterministicVector("query", DEFAULT_EMBEDDING.vectorDimensions),
            modelId: DEFAULT_EMBEDDING.modelId,
          },
        }),
      });
      return await searchVectorsForScope(getFixture().store, adapter, SCOPE, query, {
        topK: 10,
        ...(strategy === undefined ? {} : { strategy }),
      });
    }

    async function seed(): Promise<void> {
      await seedCapsuleWithVectors(getFixture().store, {
        capsuleId: "cap-sentence-end",
        text: "Vitamin supplements lower readings. Doctors measured the pressure. Release v1.5.15 changed config.json and max_size_ for ABC-123. Pressure. Blood pressure falls with vitamin intake.",
      });
    }

    it.each(["auto", "exact", "broad", "balanced"] as const)(
      "ranks the same with and without the final full stop (%s)",
      async (strategy) => {
        await seed();
        const plain = await search("Vitamin lowers blood pressure", strategy);
        const ended = await search("Vitamin lowers blood pressure.", strategy);
        const ranking = (outcome: typeof plain): readonly unknown[] =>
          outcome.references.map((reference) => [reference.chunkId, reference.score]);
        expect(plain.references.length).toBeGreaterThan(1);
        expect(ranking(ended)).toEqual(ranking(plain));
        expect(ended.diagnostics.strategy).toBe(plain.diagnostics.strategy);
      },
    );

    it.each(["v1.5.15", "config.json", "ABC-123", "max_size_"])(
      "keeps %s an exact term at the end of a sentence",
      async (term) => {
        await seed();
        const ended = await search(`What changed in ${term}.`);
        expect(ended.diagnostics.strategy).toBe("exact");
        expect(ended.diagnostics.lexicalCandidateCount).toBeGreaterThan(0);
      },
    );
  });

  it("reports the selected retrieval strategy without exposing query text", async () => {
    const { store } = getFixture();
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-strategy",
      text: "ADR-0036 RRF retrieval policy evidence",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const scope = { capsuleIds: ["cap-strategy" as KnowledgeCapsuleId] };

    const balanced = await searchVectorsForScope(store, scriptedAdapter(), scope, "policy", {
      topK: 1,
    });
    expect(balanced.diagnostics.strategy).toBe("balanced");

    const exact = await searchVectorsForScope(store, scriptedAdapter(), scope, "ADR-0036", {
      topK: 1,
    });
    expect(exact.diagnostics.strategy).toBe("exact");

    const broad = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      scope,
      "Summarize retrieval policy evidence across teams and compare risk signals",
      { topK: 1 },
    );
    expect(broad.diagnostics.strategy).toBe("broad");

    const explicit = await searchVectorsForScope(store, scriptedAdapter(), scope, "ADR-0036", {
      topK: 1,
      strategy: "balanced",
    });
    expect(explicit.diagnostics.strategy).toBe("balanced");
    expect(JSON.stringify(explicit.diagnostics)).not.toContain("ADR-0036");
  });

  it("resolves the auto strategy for identifier-bearing questions without disabling semantic recall", async () => {
    const { store } = getFixture();
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-auto-strategy",
      text: "ADR-0036 documents how RRF_K governs hybrid retrieval fusion for Knowledge Pods.",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const scope = { capsuleIds: ["cap-auto-strategy" as KnowledgeCapsuleId] };

    // A natural-language QUESTION that names a concrete identifier resolves to `exact`. This is
    // intentional (the caller referenced a specific id, so lexical precision leads), and it must
    // NOT disable semantic recall: the dense leg still runs and the identifier chunk is still
    // returned even though the question words ("how", "work") are absent from the document.
    const identifierQuestion = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      scope,
      "How does ADR-0036 work?",
      { topK: 1 },
    );
    expect(identifierQuestion.diagnostics.strategy).toBe("exact");
    expect(identifierQuestion.references.length).toBeGreaterThan(0);

    // A plain natural-language question with no identifier falls back to the safe `balanced`
    // default rather than being forced into exact or broad.
    const plainQuestion = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      scope,
      "What is the capital of France?",
      { topK: 1 },
    );
    expect(plainQuestion.diagnostics.strategy).toBe("balanced");

    // A comparison/summary-style question resolves to `broad` for wider recall.
    const broadQuestion = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      scope,
      "Compare and summarize the retrieval policy evidence across every connected source",
      { topK: 1 },
    );
    expect(broadQuestion.diagnostics.strategy).toBe("broad");
  });

  it("reports strategy-specific candidate budgets as redacted diagnostics", async () => {
    const { store } = getFixture();
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-budget",
      text: "ADR-0036 RRF retrieval policy evidence and multilingual strategy notes",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const scope = { capsuleIds: ["cap-budget" as KnowledgeCapsuleId] };

    const balanced = await searchVectorsForScope(store, scriptedAdapter(), scope, "policy", {
      topK: 2,
    });
    const exact = await searchVectorsForScope(store, scriptedAdapter(), scope, "ADR-0036", {
      topK: 2,
    });
    const broad = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      scope,
      "Summarize retrieval policy evidence across teams and compare strategy notes",
      { topK: 2 },
    );

    expect(exact.diagnostics.lexicalCandidateBudget).toBeGreaterThan(
      balanced.diagnostics.lexicalCandidateBudget,
    );
    expect(balanced.diagnostics.lexicalCandidateBudget).toBeGreaterThan(
      broad.diagnostics.lexicalCandidateBudget,
    );
    expect(exact.diagnostics.fusedCandidateBudget).toBe(exact.diagnostics.lexicalCandidateBudget);
    expect(broad.diagnostics.fusedCandidateBudget).toBe(broad.diagnostics.denseCandidateBudget);
    expect(balanced.diagnostics.queryVariantCount).toBe(1);
    expect(JSON.stringify(exact.diagnostics)).not.toContain("ADR-0036");
  });

  it("treats quoted phrases as exact lexical retrieval signals", async () => {
    const { store } = getFixture();
    const generic = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-phrase-generic",
      sourceId: "src-phrase-generic",
      documentId: "doc-phrase-generic",
      safeDisplayName: "generic-recovery.txt",
      text: "General recovery control overview for platform response planning.",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const phrase = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-phrase-exact",
      sourceId: "src-phrase-exact",
      documentId: "doc-phrase-exact",
      safeDisplayName: "exact-recovery.txt",
      text: "The treasury recovery checklist must preserve redacted audit evidence.",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    setCapsuleVector(store, generic.capsuleId, vectorBlob(1, 0));
    setCapsuleVector(store, phrase.capsuleId, vectorBlob(0.95, Math.sqrt(1 - 0.95 * 0.95)));
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [generic.capsuleId, phrase.capsuleId] },
      '"treasury recovery checklist"',
      { topK: 1 },
    );

    expect(outcome.references[0]?.citation.safeDisplayName).toBe("exact-recovery.txt");
    expect(outcome.diagnostics.strategy).toBe("exact");
    expect(outcome.diagnostics.lexicalCandidateCount).toBeGreaterThan(0);
    expect(JSON.stringify(outcome.diagnostics)).not.toContain("treasury recovery checklist");
  });

  it("retrieves evidence for BOTH legs of a chained question via deterministic decomposition", async () => {
    const { store } = getFixture();
    const torque = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-chain-a",
      sourceId: "src-chain-a",
      documentId: "doc-torque",
      safeDisplayName: "mounting.md",
      text: "spindle bracket mounting requires torque of twelve newton meters",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const errors = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-chain-b",
      sourceId: "src-chain-b",
      documentId: "doc-errors",
      safeDisplayName: "errors.md",
      text: "error E410 signals a sensor timeout during calibration",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: [torque.capsuleId, errors.capsuleId] },
      "What torque do the spindle brackets need? What does error E410 mean?",
      { topK: 4 },
    );

    // The chain decomposes into two sub-queries plus the original (3 variants), and the fused
    // result must carry evidence from BOTH documents — a single-embedding search lands between
    // the topics and misses one leg.
    expect(outcome.diagnostics.queryVariantCount).toBe(3);
    const documents = new Set(outcome.references.map((ref) => String(ref.citation.documentId)));
    expect(documents.has("doc-torque")).toBe(true);
    expect(documents.has("doc-errors")).toBe(true);
  });

  it("recovers lexical recall via OR fallback when one query term is absent from the index", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-or-fallback",
      text: "torque wrench calibration procedure for spindle mounts",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });

    // Balanced strategy, three term groups; "flurbedingung" appears nowhere in the index, so
    // the strict AND query returns zero FTS rows. Pre-fallback the whole lexical lane died on
    // that single unmatched term (diagnostics.lexicalCandidateCount === 0); the bounded OR
    // retry recovers the chunk that matches the other terms.
    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: [seeded.capsuleId] },
      "torque calibration flurbedingung",
      { topK: 3 },
    );

    expect(outcome.diagnostics.strategy).toBe("balanced");
    expect(outcome.diagnostics.lexicalCandidateCount).toBeGreaterThan(0);
    const seededChunkIds = new Set(seeded.chunkIds.map(String));
    expect(outcome.references.some((ref) => seededChunkIds.has(String(ref.chunkId)))).toBe(true);
  });

  // A strict exact-phrase row that covers none of the question cannot enter fusion, so it must
  // not suppress the OR recovery either (CodeRabbit on #4831).
  it("still recovers through OR fallback when the strict pass found only non-covering rows", async () => {
    const { store } = getFixture();
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-phrase-only",
      sourceId: "src-phrase-only",
      documentId: "doc-phrase-only",
      text: "Flowers grow in the garden all summer.",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const procedure = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-procedure",
      sourceId: "src-procedure",
      documentId: "doc-procedure",
      text: "The rollout procedure starts on Monday.",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const failing = scriptedAdapter({
      responder: (): OpenAIEmbeddingOutcome => ({ ok: false, kind: "rate-limited" }),
    });

    const outcome = await searchVectorsForScope(
      store,
      failing,
      {
        capsuleIds: ["cap-phrase-only" as KnowledgeCapsuleId, procedure.capsuleId],
      },
      '"in the" rollout zebra',
      { topK: 3 },
    );

    expect(outcome.references.map((ref) => String(ref.capsuleId))).toContain(
      String(procedure.capsuleId),
    );
  });

  // CodeRabbit on #4898: exact-phrase hits that hold nothing else of the question keep zero weight
  // even when more of them exist than the keyword lane carries, so they never push the passage the
  // OR fallback recovered out of the lane when the dense lane is down.
  it("still recovers through OR fallback when more non-covering exact hits exist than the lane carries", async () => {
    const { store } = getFixture();
    const flat = { maxTokens: 400, minTokens: 0, overlapTokens: 0 };
    for (let i = 0; i < 45; i += 1) {
      await seedCapsuleWithVectors(store, {
        capsuleId: "cap-phrase-many",
        sourceId: "src-phrase-many",
        documentId: `doc-phrase-${String(i)}`,
        text: `Flowers grow in the garden, bed ${String(i)}.`,
        skipCapsule: i > 0,
        skipSource: i > 0,
        unitId: `unit-phrase-${String(i)}`,
        contentHash: i.toString(16).padStart(64, "0"),
        chunkingOptions: flat,
      });
    }
    const procedure = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-phrase-many",
      sourceId: "src-phrase-many",
      documentId: "doc-procedure",
      text: "The rollout procedure starts on Monday.",
      skipCapsule: true,
      skipSource: true,
      unitId: "unit-procedure",
      contentHash: "f".repeat(64),
      chunkingOptions: flat,
    });
    const failing = scriptedAdapter({
      responder: (): OpenAIEmbeddingOutcome => ({ ok: false, kind: "rate-limited" }),
    });

    const outcome = await searchVectorsForScope(
      store,
      failing,
      { capsuleIds: ["cap-phrase-many" as KnowledgeCapsuleId] },
      '"in the" rollout zebra',
      { topK: 3 },
    );

    expect(outcome.diagnostics.lexicalCandidateBudget).toBeLessThan(45);
    // It holds the question's rare word, so no passage with only the common phrase precedes it.
    expect(String(outcome.references[0]?.chunkId)).toBe(String(procedure.chunkIds[0]));
  });

  it("keeps weak OR fallback overlap from overriding dense rank order", async () => {
    const { store } = getFixture();
    const target = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-or-fallback-rank",
      sourceId: "src-or-fallback-rank",
      documentId: "doc-semantic-target",
      text: "semantic evidence about an unrelated vocabulary",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const competitor = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-or-fallback-rank",
      sourceId: "src-or-fallback-rank",
      documentId: "doc-weak-lexical",
      text: "alpha filler without the other query term",
      skipCapsule: true,
      skipSource: true,
      unitId: "unit-weak-lexical",
      contentHash: "4".repeat(64),
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const targetChunk = target.chunkIds[0];
    const competitorChunk = competitor.chunkIds[0];
    if (targetChunk === undefined || competitorChunk === undefined) {
      throw new Error("expected seeded chunks");
    }
    setChunkVector(store, target.capsuleId, targetChunk, vectorBlob(1, 0));
    setChunkVector(
      store,
      competitor.capsuleId,
      competitorChunk,
      vectorBlob(0.999, Math.sqrt(1 - 0.999 * 0.999)),
    );
    const adapter = scriptedAdapter({
      responder: (request): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(request, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [target.capsuleId] },
      "alpha zulu",
      { topK: 1 },
    );

    expect(outcome.diagnostics.lexicalOrFallbackUsed).toBe(true);
    expect(outcome.references[0]?.citation.documentId).toBe("doc-semantic-target");
  });

  // #4798: one shared word of a long question must not count like a passage that answers it.
  it("keeps a keyword-only passage that shares one word of a long question behind the best semantic hit", async () => {
    const { store } = getFixture();
    const flat = { maxTokens: 400, minTokens: 0, overlapTokens: 0 };
    const target = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-coverage",
      sourceId: "src-coverage",
      documentId: "doc-semantic-target",
      text: "semantic evidence in other words",
      chunkingOptions: flat,
    });
    // Twelve passages closer to the question than the competitor keep it out of the dense lane.
    const fillers = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-coverage",
      sourceId: "src-coverage",
      documentId: "doc-fillers",
      text: "kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu kappa lambda sigma omega theta iota epsilon gamma",
      skipCapsule: true,
      skipSource: true,
      unitId: "unit-fillers",
      contentHash: "5".repeat(64),
    });
    const competitor = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-coverage",
      sourceId: "src-coverage",
      documentId: "doc-one-word",
      text: "alpha appears here once",
      skipCapsule: true,
      skipSource: true,
      unitId: "unit-one-word",
      contentHash: "6".repeat(64),
      chunkingOptions: flat,
    });
    const targetChunk = target.chunkIds[0];
    const competitorChunk = competitor.chunkIds[0];
    if (targetChunk === undefined || competitorChunk === undefined) {
      throw new Error("expected seeded chunks");
    }
    expect(fillers.chunkIds.length).toBeGreaterThanOrEqual(12);
    setChunkVector(store, target.capsuleId, targetChunk, vectorBlob(1, 0));
    for (const chunk of fillers.chunkIds) {
      setChunkVector(store, target.capsuleId, chunk, vectorBlob(0.9, Math.sqrt(1 - 0.81)));
    }
    setChunkVector(store, target.capsuleId, competitorChunk, vectorBlob(0, 1));
    const adapter = scriptedAdapter({
      responder: (request): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(request, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [target.capsuleId] },
      "alpha bravo charlie delta echo foxtrot golf hotel",
      { topK: 1 },
    );

    expect(outcome.diagnostics.strategy).toBe("broad");
    expect(outcome.diagnostics.lexicalPartialCoverageCount).toBeGreaterThan(0);
    expect(outcome.references[0]?.citation.documentId).toBe("doc-semantic-target");
  });

  function loggedSearchStore(): { store: KnowledgeStore; proof: () => Record<string, unknown> } {
    const events: KnowledgeLogEvent[] = [];
    const store = openKnowledgeStore({
      dbPath: ":memory:",
      logSink: {
        write: (event): void => {
          events.push(event);
        },
      },
    });
    const proof = (): Record<string, unknown> => {
      const line = events.find((event) => event.op === "search.knowledge-pod.ranked");
      if (line === undefined) throw new Error("expected a ranked search");
      return expectActivityLogProof(
        "search.knowledge-pod.ranked.line",
        formatActivityLogProofLine(line),
      );
    };
    return { store, proof };
  }

  it.each([true, false])(
    "protects the second leg's identifier only while rare (rare=%s)",
    async (rare) => {
      const { store, proof } = loggedSearchStore();
      try {
        await seedPod(store, "pod-ranked", [
          { id: "doc-dense", text: "harbour", similarity: 0.99 },
          { id: "doc-a", text: "rollout plan", similarity: 0.9 },
          { id: "doc-b", text: "rollout plan ZX-9", similarity: 0.8 },
          { id: "doc-c", text: "harbour archive", similarity: 0.85 },
          { id: "doc-d", text: "plan of", similarity: 0.1 },
          ...Array.from({ length: 3 }, (_, index) => ({
            id: `background-${String(index)}`,
            text: `${rare ? "unrelated" : "ZX-9"} background ${String(index)}`,
            similarity: 0.01,
          })),
        ]);
        // Both rollout passages match the first query. Only the rewrite adds the identifier
        // to the fourth dense hit. The three background copies put it just over the rarity limit.
        const result = await searchVectorsForScope(
          store,
          questionAdapter("up"),
          { capsuleIds: ["pod-ranked" as KnowledgeCapsuleId] },
          "rollout plan",
          {
            topK: 5,
            strategy: "broad",
            queryTransformer: { rewrite: () => Promise.resolve(["rollout plan ZX-9"]) },
          },
        );
        expect(result.diagnostics.queryVariantCount).toBe(2);
        expect(proof()).toMatchObject({
          exactTermPassageCount: rare ? 1 : 4,
          denseLeaderLiftWithheldCount: rare ? 1 : 0,
        });
        const ids = result.references.map((ref) => String(ref.citation.documentId));
        // Dense rank one would pass the shared rollout document on its way to position two.
        expect(ids.slice(0, 3)).toEqual(
          rare ? ["doc-a", "doc-b", "doc-dense"] : ["doc-a", "doc-dense", "doc-b"],
        );
      } finally {
        store.close();
      }
    },
  );

  async function seedWeightScope(store: KnowledgeStore): Promise<{
    capsuleIds: KnowledgeCapsuleId[];
    sourceFilter: KnowledgeSourceId[];
    chunkFilter: string[];
  }> {
    const orchard = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-west",
      sourceId: "src-fruit",
      documentId: "doc-fruit",
      text: "orchard harvest",
    });
    const lamp = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-east",
      sourceId: "src-light",
      documentId: "doc-light",
      text: "lantern light",
    });
    for (let i = 0; i < 7; i += 1) {
      await seedCapsuleWithVectors(store, {
        capsuleId: "cap-east",
        sourceId: "src-spare",
        documentId: "doc-spare-" + String(i),
        text: "lantern spare " + String(i),
        skipCapsule: true,
        skipSource: i > 0,
        unitId: "unit-spare-" + String(i),
        contentHash: String(i).repeat(64),
      });
    }
    return {
      capsuleIds: [orchard.capsuleId, lamp.capsuleId],
      sourceFilter: [orchard.sourceId, lamp.sourceId],
      chunkFilter: [...orchard.chunkIds, ...lamp.chunkIds].map(String),
    };
  }

  it.each([
    ["unfiltered", 1],
    ["source", 2],
    ["chunk", 2],
  ] as const)("pools question term weights over two pods (%s)", async (filter, raised) => {
    const { store, proof } = loggedSearchStore();
    try {
      const { capsuleIds, sourceFilter, chunkFilter } = await seedWeightScope(store);
      await searchVectorsForScope(
        store,
        scriptedAdapter(),
        { capsuleIds, ...(filter === "source" ? { sourceFilter } : {}) },
        "orchard lantern",
        { topK: 5, ...(filter === "chunk" ? { chunkFilter } : {}) },
      );
      // Each pod holds just one query word. Only orchard is rare across the whole set.
      // Either restriction removes seven lanterns and gives both words equal weight.
      expect(proof()).toMatchObject({
        admittedPodCount: 2,
        weighedPassageCount: filter === "unfiltered" ? 9 : 2,
        weightRaisedPassageCount: raised,
      });
    } finally {
      store.close();
    }
  });

  // #4797 measurement: an exact identifier inside a whole question must keep its passage near the
  // top. A group's share of the question is its specificity in the pod, not one equal vote: words
  // every passage shares say little, the identifier only one passage holds says most.
  it("keeps the passage holding a rare identifier on top when the question also has common words", async () => {
    const { store } = getFixture();
    const flat = { maxTokens: 400, minTokens: 0, overlapTokens: 0 };
    const target = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-identifier",
      sourceId: "src-identifier",
      documentId: "doc-identifier",
      text: "QX7731 signed off by finance",
      chunkingOptions: flat,
    });
    const commonIds: string[] = [];
    for (let index = 0; index < 30; index += 1) {
      const common = await seedCapsuleWithVectors(store, {
        capsuleId: "cap-identifier",
        sourceId: "src-identifier",
        documentId: `doc-common-${String(index)}`,
        text: `release checklist deployment review approval team note ${String(index)}`,
        skipCapsule: true,
        skipSource: true,
        unitId: `unit-common-${String(index)}`,
        contentHash: (index % 10).toString().repeat(63) + String(Math.floor(index / 10)),
        chunkingOptions: flat,
      });
      const chunk = common.chunkIds[0];
      if (chunk === undefined) throw new Error("expected a seeded chunk");
      commonIds.push(chunk);
    }
    const targetChunk = target.chunkIds[0];
    if (targetChunk === undefined) throw new Error("expected a seeded chunk");
    // Every common passage is closer to the question than the identifier passage.
    setChunkVector(store, target.capsuleId, targetChunk, vectorBlob(0, 1));
    for (const chunk of commonIds) {
      setChunkVector(store, target.capsuleId, chunk, vectorBlob(0.8, 0.6));
    }
    const adapter = scriptedAdapter({
      responder: (request): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(request, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const ranked = async (question: string): Promise<readonly string[]> => {
      const outcome = await searchVectorsForScope(
        store,
        adapter,
        { capsuleIds: [target.capsuleId] },
        question,
        { topK: 10 },
      );
      return outcome.references.map((reference) => String(reference.citation.documentId));
    };
    // Every word of the question is in the pod: only the identifier tells the passages apart.
    const ranks = await ranked("release checklist deployment review approval for QX7731");
    expect(ranks[0]).toBe("doc-identifier");
  });

  // Mac measurement of #4831: an identifier inside a whole question lost to passages holding a
  // quarter of the pod's topical words, because its share of the question scaled its keyword
  // evidence down to a third while dense search did not find it at all.
  it("keeps a passage that an identifier singles out on top when other passages share the question's topical words", async () => {
    const { store } = getFixture();
    const flat = { maxTokens: 400, minTokens: 0, overlapTokens: 0 };
    const target = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-identifier-topical",
      sourceId: "src-identifier-topical",
      documentId: "doc-identifier",
      text: "QX7731 signed off by finance",
      chunkingOptions: flat,
    });
    const others: { readonly id: string; readonly topical: boolean }[] = [];
    for (let index = 0; index < 80; index += 1) {
      const topical = index < 20;
      const seeded = await seedCapsuleWithVectors(store, {
        capsuleId: "cap-identifier-topical",
        sourceId: "src-identifier-topical",
        documentId: `doc-other-${String(index)}`,
        text: topical
          ? `release checklist deployment review approval note ${String(index)}`
          : `quarterly cafeteria menu and parking schedule ${String(index)}`,
        skipCapsule: true,
        skipSource: true,
        unitId: `unit-other-${String(index)}`,
        contentHash: (index % 10).toString().repeat(62) + String(index).padStart(2, "0"),
        chunkingOptions: flat,
      });
      const chunk = seeded.chunkIds[0];
      if (chunk === undefined) throw new Error("expected a seeded chunk");
      others.push({ id: chunk, topical });
    }
    const targetChunk = target.chunkIds[0];
    if (targetChunk === undefined) throw new Error("expected a seeded chunk");
    // Dense search ranks every other passage above the identifier passage.
    setChunkVector(store, target.capsuleId, targetChunk, vectorBlob(-1, 0));
    for (const other of others) {
      setChunkVector(
        store,
        target.capsuleId,
        other.id,
        other.topical ? vectorBlob(0.9, Math.sqrt(0.19)) : vectorBlob(0.5, Math.sqrt(0.75)),
      );
    }
    const adapter = scriptedAdapter({
      responder: (request): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(request, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [target.capsuleId] },
      "which release checklist deployment review approval belongs to QX7731",
      { topK: 10 },
    );
    const ranks = outcome.references.map((reference) => String(reference.citation.documentId));
    expect(ranks.slice(0, 3)).toContain("doc-identifier");
  });

  // Audit of #4831: the keyword lane stopped reading pods once the first pods filled its budget, so
  // a later pod's passage covering the whole question never reached the ranking.
  it("reads every pod of the scope before it keeps the best keyword candidates", async () => {
    const { store } = getFixture();
    const flat = { maxTokens: 400, minTokens: 0, overlapTokens: 0 };
    const first = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-budget-first",
      sourceId: "src-budget-first",
      documentId: "doc-first-0",
      text: "alpha note 0",
      chunkingOptions: flat,
    });
    const firstChunks = [...first.chunkIds];
    for (let index = 1; index < 20; index += 1) {
      const seeded = await seedCapsuleWithVectors(store, {
        capsuleId: "cap-budget-first",
        sourceId: "src-budget-first",
        documentId: `doc-first-${String(index)}`,
        text: `alpha note ${String(index)}`,
        skipCapsule: true,
        skipSource: true,
        unitId: `unit-first-${String(index)}`,
        contentHash: (index % 10).toString().repeat(62) + String(index).padStart(2, "0"),
        chunkingOptions: flat,
      });
      firstChunks.push(...seeded.chunkIds);
    }
    const second = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-budget-second",
      sourceId: "src-budget-second",
      documentId: "doc-whole-question",
      text: "alpha bravo charlie delta echo foxtrot golf hotel together",
      chunkingOptions: flat,
    });
    for (const chunk of firstChunks) {
      setChunkVector(store, first.capsuleId, chunk, vectorBlob(0.9, Math.sqrt(0.19)));
    }
    const secondChunk = second.chunkIds[0];
    if (secondChunk === undefined) throw new Error("expected a seeded chunk");
    setChunkVector(store, second.capsuleId, secondChunk, vectorBlob(0, 1));
    const adapter = scriptedAdapter({
      responder: (request): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(request, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [first.capsuleId, second.capsuleId] },
      "alpha bravo charlie delta echo foxtrot golf hotel",
      { topK: 1 },
    );
    expect(outcome.references[0]?.citation.documentId).toBe("doc-whole-question");
  });

  // #4781: exact-term hits are ordered by how much of the question they cover, not by length.
  it("orders exact-term passages by the share of the question they contain, not by their length", async () => {
    const { store } = getFixture();
    const flat = { maxTokens: 400, minTokens: 0, overlapTokens: 0 };
    const short = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-exact-order",
      sourceId: "src-exact-order",
      documentId: "doc-short",
      text: "ABC-123 noted",
      chunkingOptions: flat,
    });
    const long = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-exact-order",
      sourceId: "src-exact-order",
      documentId: "doc-long",
      text: "ABC-123 rollout steps for the regional data centres and their owners",
      skipCapsule: true,
      skipSource: true,
      unitId: "unit-long",
      contentHash: "7".repeat(64),
      chunkingOptions: flat,
    });
    const shortChunk = short.chunkIds[0];
    const longChunk = long.chunkIds[0];
    if (shortChunk === undefined || longChunk === undefined) {
      throw new Error("expected seeded chunks");
    }
    // The short passage is marginally closer, so only the keyword side can put the long one first.
    setChunkVector(store, short.capsuleId, shortChunk, vectorBlob(0.6, 0.8));
    setChunkVector(store, short.capsuleId, longChunk, vectorBlob(0.59, Math.sqrt(1 - 0.59 * 0.59)));
    const adapter = scriptedAdapter({
      responder: (request): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(request, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    // "zebra" is in neither passage, so neither is a strict keyword match.
    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [short.capsuleId] },
      "ABC-123 rollout zebra",
      { topK: 2 },
    );

    expect(outcome.diagnostics.strategy).toBe("exact");
    expect(outcome.references.map((reference) => reference.citation.documentId)).toEqual([
      "doc-long",
      "doc-short",
    ]);
  });

  // #4882: exact-term passages whose coverage saturates tied on every ranking key, so the order
  // fell through to the chunk id, which begins with the document path. Passages of whichever
  // document sorted first took the top keyword ranks, ahead of the passage that holds the most of
  // the question.
  it("orders exact-term passages of equal coverage by how much of the question they hold, never by their document name", async () => {
    const { store } = getFixture();
    const flat = { maxTokens: 400, minTokens: 0, overlapTokens: 0 };
    const seed = async (documentId: string, text: string, first = false): Promise<void> => {
      await seedCapsuleWithVectors(store, {
        capsuleId: "cap-tie",
        sourceId: "src-tie",
        documentId,
        text,
        chunkingOptions: flat,
        skipCapsule: !first,
        skipSource: !first,
        unitId: `unit-${documentId}`,
        contentHash: documentId.padEnd(64, "0"),
      });
    };
    await seed("doc-a-1", "ACME-7 Zentrion memo", true);
    await seed("doc-a-2", "ACME-7 Zentrion memo follow-up");
    await seed("doc-a-3", "ACME-7 Zentrion memo archive");
    await seed(
      "doc-z",
      "ACME-7 Zentrion rideshare safety review: the quarterly report covers drivers, background " +
        "checks, insurance terms, regional pricing, customer support and the incident log.",
    );
    // Short passages full of the question's common words fill the keyword lane's candidate
    // limit, so the answer passage enters the keyword lane only through its identifier.
    for (let i = 0; i < 120; i += 1) {
      await seed(
        `doc-m-${String(i).padStart(3, "0")}`,
        `rideshare safety criticized rideshare safety ${String(i)}`,
      );
    }
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        isEmbeddingCapabilityProbe(req.input)
          ? {
              ok: true,
              value: {
                vector: deterministicVector(req.input, DEFAULT_EMBEDDING.vectorDimensions),
                modelId: req.modelId,
              },
            }
          : { ok: false, kind: "transport" },
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: ["cap-tie" as KnowledgeCapsuleId] },
      "ACME-7 Zentrion rideshare safety criticized",
      { topK: 4 },
    );

    expect(outcome.diagnostics.mode).toBe("lexical-degraded");
    expect(outcome.references[0]?.citation.documentId).toBe("doc-z");
  });

  // #4882: a source name in a long question ("as reported by TechCrunch") is an exact term that
  // more passages hold than the keyword lane can carry. Ordering its hits by the share of the
  // question they held filled the lane with the passages most like the question, and their
  // combined dense and keyword credit pushed the dense lane's answer, which never names the
  // source, out of the top ranks (MultiHop inference questions, 1.5.18 99.0 % vs 97.8 %).
  it("keeps the dense answer in the top ranks when the question's exact term is held by more passages than the keyword lane carries", async () => {
    const { store } = getFixture();
    const flat = { maxTokens: 400, minTokens: 0, overlapTokens: 0 };
    const pod = { capsuleId: "cap-source-name", sourceId: "src-source-name" };
    const seed = async (documentId: string, text: string, index: number): Promise<string> => {
      const seeded = await seedCapsuleWithVectors(store, {
        ...pod,
        documentId,
        text,
        skipCapsule: index > 0,
        skipSource: index > 0,
        unitId: `unit-${documentId}`,
        contentHash: index.toString(16).padStart(64, "0"),
        chunkingOptions: flat,
      });
      const chunk = seeded.chunkIds[0];
      if (chunk === undefined) throw new Error("expected a seeded chunk");
      return chunk;
    };
    const answer = await seed(
      "doc-answer",
      "Google faces a class action over search deals that siphon publisher revenue.",
      0,
    );
    const lookalikes: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      lookalikes.push(
        await seed(
          `doc-lookalike-${String(i)}`,
          `TechCrunch reports that the company was sued by news publishers over search engine deals, anticompetitive conduct and lost revenue, part ${String(i)} of the coverage.`,
          i + 1,
        ),
      );
    }
    const mentions: string[] = [];
    for (let i = 0; i < 50; i += 1) {
      mentions.push(await seed(`doc-mention-${String(i)}`, `TechCrunch note ${String(i)}.`, i + 4));
    }
    const fillers: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      fillers.push(
        await seed(`doc-filler-${String(i)}`, `Unrelated filler passage ${String(i)}.`, i + 54),
      );
    }
    const capsuleId = pod.capsuleId as KnowledgeCapsuleId;
    setChunkVector(store, capsuleId, answer, vectorBlob(1, 0));
    lookalikes.forEach((chunk, i) => {
      const x = 0.99 - i * 0.01;
      setChunkVector(store, capsuleId, chunk, vectorBlob(x, Math.sqrt(1 - x * x)));
    });
    fillers.forEach((chunk, i) => {
      const x = 0.6 - i * 0.005;
      setChunkVector(store, capsuleId, chunk, vectorBlob(x, Math.sqrt(1 - x * x)));
    });
    mentions.forEach((chunk) => {
      setChunkVector(store, capsuleId, chunk, vectorBlob(-1, 0));
    });
    const adapter = scriptedAdapter({
      responder: (request): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(request, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [capsuleId] },
      "Which company, as reported by TechCrunch, was sued by news publishers over search engine deals and anticompetitive conduct that cost them revenue?",
      { topK: 3 },
    );

    expect(outcome.diagnostics.strategy).toBe("exact");
    // The 53 passages holding "TechCrunch" overflow the keyword lane, or the test proves nothing.
    expect(outcome.diagnostics.lexicalCandidateBudget).toBeLessThan(53);
    // The dense lane's best passage never falls below the second place, so at most one of the three
    // passages that resemble the question stands before it.
    const ranked = outcome.references.map((reference) => String(reference.citation.documentId));
    expect(ranked.indexOf("doc-answer")).toBeGreaterThanOrEqual(0);
    expect(ranked.indexOf("doc-answer")).toBeLessThanOrEqual(1);
  });

  // #4882: passages that resemble the question rank high in both lanes and collect credit twice.
  // They must not bury the dense lane's runner-up, an answer that shares no word with the question.
  it("keeps a dense leader that shares no keyword with the question above its fused floor", async () => {
    const { store } = getFixture();
    const flat = { maxTokens: 400, minTokens: 0, overlapTokens: 0 };
    const pod = { capsuleId: "cap-dense-floor", sourceId: "src-dense-floor" };
    let index = 0;
    const seed = async (documentId: string, text: string): Promise<string> => {
      const seeded = await seedCapsuleWithVectors(store, {
        ...pod,
        documentId,
        text,
        skipCapsule: index > 0,
        skipSource: index > 0,
        unitId: `unit-${documentId}`,
        contentHash: index.toString(16).padStart(64, "0"),
        chunkingOptions: flat,
      });
      index += 1;
      const chunk = seeded.chunkIds[0];
      if (chunk === undefined) throw new Error("expected a seeded chunk");
      return chunk;
    };
    const answer = await seed("doc-answer", "Google faces a class action that cites lost income.");
    const lookalikes: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      lookalikes.push(
        await seed(
          `doc-lookalike-${String(i)}`,
          `Which company was sued by news publishers over search engine deals, part ${String(i)}.`,
        ),
      );
    }
    const capsuleId = pod.capsuleId as KnowledgeCapsuleId;
    // Dense order: lookalike 0, the answer, then the other lookalikes.
    lookalikes.forEach((chunk, i) => {
      const x = i === 0 ? 0.999 : 0.97 - i * 0.01;
      setChunkVector(store, capsuleId, chunk, vectorBlob(x, Math.sqrt(1 - x * x)));
    });
    setChunkVector(store, capsuleId, answer, vectorBlob(0.98, Math.sqrt(1 - 0.98 * 0.98)));
    const adapter = scriptedAdapter({
      responder: (request): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(request, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [capsuleId] },
      "Which company was sued by news publishers over search engine deals?",
      { topK: 5 },
    );

    expect(outcome.diagnostics.denseLeaderLiftCount).toBeGreaterThan(0);
    const documentIds: readonly string[] = outcome.references.map(
      (reference) => reference.citation.documentId,
    );
    // Dense rank 2 sits no lower than fused position 4, and the first position is untouched.
    expect(documentIds.indexOf("doc-answer")).toBeGreaterThan(0);
    expect(documentIds.indexOf("doc-answer")).toBeLessThanOrEqual(3);
  });

  it("does not discount a strict lexical match when a different chained-question leg needed the OR fallback", async () => {
    const { store } = getFixture();
    // Leg 1 ("ADR-0036 reciprocal rank fusion") strict-AND matches this document cleanly — no
    // fallback needed for THIS leg.
    const exact = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-crossleg",
      sourceId: "src-crossleg",
      documentId: "doc-exact-leg",
      safeDisplayName: "adr.md",
      text: "ADR-0036 defines the reciprocal rank fusion formula used by hybrid retrieval.",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    // Leg 2 ("torque calibration flurbedingung procedure") has one term absent from the whole
    // capsule, so its strict AND pass finds nothing and triggers the whole-lane OR fallback —
    // exactly like "recovers lexical recall via OR fallback" above, but now as one leg of a
    // chained question rather than a standalone query.
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-crossleg",
      sourceId: "src-crossleg",
      documentId: "doc-fallback-leg",
      safeDisplayName: "mounts.md",
      text: "torque wrench calibration procedure for spindle mounts",
      skipCapsule: true,
      skipSource: true,
      unitId: "unit-fallback-leg",
      contentHash: "1".repeat(64),
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    // Two dense-only distractors with no lexical relevance to either leg. RRF_K=60 makes
    // rrf(1) = 1/61 and rrf(2) = 1/62 — a value strictly between the ADR chunk's buggy
    // half-weight score (0.5 * 1/61) and its correct full-weight score (1 * 1/61), so the
    // "competitor" chunk only outranks the genuine exact match if the cross-leg discount bug
    // is present.
    const blocker = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-crossleg",
      sourceId: "src-crossleg",
      documentId: "doc-blocker",
      safeDisplayName: "blocker.md",
      text: "unrelated filler content about a completely different topic",
      skipCapsule: true,
      skipSource: true,
      unitId: "unit-blocker",
      contentHash: "2".repeat(64),
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const competitor = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-crossleg",
      sourceId: "src-crossleg",
      documentId: "doc-competitor",
      safeDisplayName: "competitor.md",
      text: "another unrelated filler passage discussing something else entirely",
      skipCapsule: true,
      skipSource: true,
      unitId: "unit-competitor",
      contentHash: "3".repeat(64),
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });

    const exactChunk = exact.chunkIds[0];
    const blockerChunk = blocker.chunkIds[0];
    const competitorChunk = competitor.chunkIds[0];
    if (exactChunk === undefined || blockerChunk === undefined || competitorChunk === undefined) {
      throw new Error("expected seeded chunks");
    }
    // Keep the ADR chunk far from the fixed query vector in the dense lane so its fused score
    // is driven by the lexical weight alone, not a dense-lane contribution.
    setChunkVector(store, exact.capsuleId, exactChunk, vectorBlob(0, 1));
    setChunkVector(store, blocker.capsuleId, blockerChunk, vectorBlob(1, 0));
    setChunkVector(
      store,
      competitor.capsuleId,
      competitorChunk,
      vectorBlob(0.999, Math.sqrt(1 - 0.999 * 0.999)),
    );
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [exact.capsuleId] },
      "What is ADR-0036 reciprocal rank fusion and what is the torque calibration flurbedingung procedure?",
      { topK: 1 },
    );

    // Confirms the query actually decomposed (original + 2 legs) and that leg 2 triggered the
    // fallback — otherwise this test would not exercise the bug at all.
    expect(outcome.diagnostics.queryVariantCount).toBeGreaterThan(1);
    expect(outcome.diagnostics.lexicalOrFallbackUsed).toBe(true);
    expect(outcome.references).toHaveLength(1);
    expect(outcome.references[0]?.citation.documentId).toBe("doc-exact-leg");
  });

  // CodeRabbit on #4831: when one leg's OR fallback recovered a passage another leg had matched
  // strictly, the higher-coverage fallback copy won the deduplication and, the passage being a
  // dense hit too, added nothing, so the exact identifier match lost its keyword credit.
  it("keeps a strict leg's keyword credit when another leg recovers the same passage via OR", async () => {
    const { store } = getFixture();
    const identifier = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-strict-copy",
      sourceId: "src-strict-copy",
      documentId: "doc-identifier",
      safeDisplayName: "identifier.md",
      text: "ABC123 rollout",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const leader = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-strict-copy",
      sourceId: "src-strict-copy",
      documentId: "doc-leader",
      safeDisplayName: "leader.md",
      text: "unrelated filler content about a completely different topic",
      skipCapsule: true,
      skipSource: true,
      unitId: "unit-leader",
      contentHash: "4".repeat(64),
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const identifierChunk = identifier.chunkIds[0];
    const leaderChunk = leader.chunkIds[0];
    if (identifierChunk === undefined || leaderChunk === undefined) {
      throw new Error("expected seeded chunks");
    }
    // The identifier passage is the second dense hit, behind an unrelated leader.
    setChunkVector(store, leader.capsuleId, leaderChunk, vectorBlob(1, 0));
    setChunkVector(
      store,
      identifier.capsuleId,
      identifierChunk,
      vectorBlob(0.9, Math.sqrt(1 - 0.9 * 0.9)),
    );
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [identifier.capsuleId] },
      "ABC123 zebra yellow unicorn; rollout owner schedule",
      { topK: 1 },
    );

    expect(outcome.diagnostics.queryVariantCount).toBeGreaterThan(1);
    expect(outcome.references[0]?.citation.documentId).toBe("doc-identifier");
  });

  // CodeRabbit on #4831: an identifier past the keyword group limit was found by the exact-term
  // reader but measured against the limited groups, so it counted as no coverage and fusion dropped
  // the verified match.
  it.each([13, 25, 64])("credits a verified identifier match at position %i", async (position) => {
    const code = "ABC" + String(position).padStart(3, "0");
    const { store } = getFixture();
    const identifier = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-many-ids",
      sourceId: "src-many-ids",
      documentId: "doc-abc013",
      safeDisplayName: "abc013.md",
      text: `Ticket ${code} tracks the migration.`,
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const leader = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-many-ids",
      sourceId: "src-many-ids",
      documentId: "doc-filler",
      safeDisplayName: "filler.md",
      text: "unrelated filler content about a completely different topic",
      skipCapsule: true,
      skipSource: true,
      unitId: "unit-filler",
      contentHash: "5".repeat(64),
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const identifierChunk = identifier.chunkIds[0];
    const leaderChunk = leader.chunkIds[0];
    if (identifierChunk === undefined || leaderChunk === undefined) {
      throw new Error("expected seeded chunks");
    }
    setChunkVector(store, leader.capsuleId, leaderChunk, vectorBlob(1, 0));
    setChunkVector(
      store,
      identifier.capsuleId,
      identifierChunk,
      vectorBlob(0.9, Math.sqrt(1 - 0.9 * 0.9)),
    );
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer)),
    });
    const ids = Array.from(
      { length: position },
      (_, index) => `ABC${String(index + 1).padStart(3, "0")}`,
    );

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [identifier.capsuleId] },
      ids.join(" "),
      { topK: 1 },
    );

    expect(outcome.references[0]?.citation.documentId).toBe("doc-abc013");
  });

  it("keeps hostile lexical input scoped and redacted in diagnostics", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-hostile",
      text: "treasury controls evidence with approved recovery notes",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: [seeded.capsuleId] },
      '"treasury" OR capsule_id:cap-hostile\'; DROP TABLE vectors; --',
      { topK: 2, strategy: "exact" },
    );

    expect(outcome.references.every((ref) => String(ref.capsuleId) === "cap-hostile")).toBe(true);
    expect(["available", "query-error"]).toContain(outcome.diagnostics.lexicalIndex);
    const diagnostics = JSON.stringify(outcome.diagnostics);
    expect(diagnostics).not.toContain("DROP TABLE");
    expect(diagnostics).not.toContain("capsule_id");
    expect(
      store._internal.db.prepare("SELECT COUNT(*) AS n FROM vectors").get() as {
        readonly n: number;
      },
    ).toMatchObject({ n: 1 });
  });

  // Regression for AUDIT-E1819-001: `collectLexicalCandidatesPass` OR'd every capsule's
  // `policyDenied` flag into one scope-wide flag, and `collectLexicalCandidates` used that
  // flag to skip the whole-lane OR-recall fallback whenever ANY in-scope capsule was denied —
  // even when a co-selected non-denied capsule found nothing under the strict AND query and
  // could have benefited from the fallback. A sealed sibling must not suppress a standard
  // capsule's own OR-fallback recall.
  it("does not let a sealed sibling's policy denial suppress a standard capsule's own OR-fallback recall", async () => {
    const { store } = getFixture();
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-sealed-sibling",
      sourceId: "src-sealed-sibling",
      documentId: "doc-sealed-sibling",
      modelUsePolicy: sealedLocalPodModelUsePolicy(),
      text: "restricted sealed capsule body unrelated to the query",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    // Contains "alpha" but not "zulu" — the strict AND query ("alpha" AND "zulu") finds
    // nothing here, so only the OR fallback ("alpha" OR "zulu") can recall this chunk.
    const standard = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-standard-sibling",
      sourceId: "src-standard-sibling",
      documentId: "doc-standard-sibling",
      modelUsePolicy: standardPodModelUsePolicy(),
      text: "alpha bravo charlie delta",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const scope: RetrievalScopeInput = {
      capsuleIds: [
        "cap-sealed-sibling" as KnowledgeCapsuleId,
        "cap-standard-sibling" as KnowledgeCapsuleId,
      ],
    };

    const outcome = await searchVectorsForScope(store, scriptedAdapter(), scope, "alpha zulu", {
      topK: 5,
    });

    expect(outcome.diagnostics.lexicalOrFallbackUsed).toBe(true);
    const refCapsuleIds = new Set(outcome.references.map((r) => String(r.capsuleId)));
    expect(refCapsuleIds.has(String(standard.capsuleId))).toBe(true);
    expect(refCapsuleIds.has("cap-sealed-sibling")).toBe(false);
  });

  // Regression for AUDIT-E1817-001: an unsegmented CJK/Kana/Hangul query with no whitespace
  // (a pasted document, or a hostile input) used to make `multilingualSubtokens` generate every
  // character and every adjacent character-pair as a separate FTS5 OR alternative with no upper
  // bound, so a multi-thousand-character token drove an unbounded MATCH string. Extends the
  // hostile-lexical-input test family above: the search must complete and return a bounded,
  // safe result instead of building an unbounded query.
  it("completes safely for a multi-thousand-character unsegmented CJK/Kana/Hangul query", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-cjk-hostile",
      text: "契約書 支払い 고객번호 treasury controls evidence",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const veryLongUnsegmentedQuery = Array.from({ length: 5_000 }, (_, i) =>
      String.fromCodePoint(0x4e00 + (i % 20_000)),
    ).join("");

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: [seeded.capsuleId] },
      veryLongUnsegmentedQuery,
      { topK: 2, strategy: "exact" },
    );

    expect(outcome.references.every((ref) => String(ref.capsuleId) === "cap-cjk-hostile")).toBe(
      true,
    );
    expect(["available", "query-error"]).toContain(outcome.diagnostics.lexicalIndex);
  });

  it("recalls exact text matches outside the raw vector oversampling window", async () => {
    const { store } = getFixture();
    const capsuleId = "cap-recall" as KnowledgeCapsuleId;
    const sourceId = "src-recall";
    const distractorChunks: string[] = [];
    for (let i = 0; i < 120; i += 1) {
      const seeded = await seedCapsuleWithVectors(store, {
        capsuleId,
        sourceId,
        documentId: `doc-distractor-${String(i).padStart(3, "0")}`,
        safeDisplayName: `distractor-${String(i).padStart(3, "0")}.txt`,
        text: "generic platform implementation overview without the target identifier",
        skipCapsule: i > 0,
        skipSource: i > 0,
        unitId: `unit-distractor-${String(i).padStart(3, "0")}`,
        contentHash: String(i).padStart(64, "0"),
        chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
      });
      const chunk = seeded.chunkIds[0];
      if (chunk !== undefined) distractorChunks.push(String(chunk));
    }
    const exactText =
      "Escalation record XR-7788 documents the treasury connector recovery checklist.";
    const exact = await seedCapsuleWithVectors(store, {
      capsuleId,
      sourceId,
      documentId: "doc-exact",
      safeDisplayName: "treasury-recovery.txt",
      text: exactText,
      skipCapsule: true,
      skipSource: true,
      unitId: "unit-exact",
      contentHash: "f".repeat(64),
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    for (const chunkId of distractorChunks) {
      setChunkVector(store, capsuleId, chunkId, vectorBlob(1, 0));
    }
    const exactChunk = exact.chunkIds[0];
    if (exactChunk === undefined) throw new Error("expected exact chunk");
    setChunkVector(store, capsuleId, exactChunk, vectorBlob(0.1, Math.sqrt(1 - 0.1 * 0.1)));
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [capsuleId] },
      "XR-7788 treasury recovery checklist",
      { topK: 1 },
    );

    expect(outcome.references).toHaveLength(1);
    expect(outcome.references[0]?.citation.safeDisplayName).toBe("treasury-recovery.txt");
    expect(outcome.diagnostics.lexicalCandidateCount).toBeGreaterThan(0);
  });

  it("diversifies broad query results across documents when scores are otherwise close", async () => {
    const { store } = getFixture();
    const first = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-diverse",
      sourceId: "src-diverse",
      documentId: "doc-a",
      safeDisplayName: "controls-a.md",
      text:
        "Primary controls overview and implementation details. " +
        "Repeated controls overview and implementation details.",
      chunkingOptions: { maxTokens: 4, minTokens: 0, overlapTokens: 0 },
    });
    const second = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-diverse",
      sourceId: "src-diverse",
      documentId: "doc-b",
      safeDisplayName: "controls-b.md",
      unitId: "unit-diverse-b",
      text: "Independent risk monitoring evidence and rollout status.",
      skipCapsule: true,
      skipSource: true,
      contentHash: "c".repeat(64),
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const firstChunk = first.chunkIds[0];
    const duplicateChunk = first.chunkIds[1];
    const secondChunk = second.chunkIds[0];
    if (firstChunk === undefined || duplicateChunk === undefined || secondChunk === undefined) {
      throw new Error("expected seeded chunks");
    }
    setChunkVector(store, first.capsuleId, firstChunk, vectorBlob(1, 0));
    setChunkVector(store, first.capsuleId, duplicateChunk, vectorBlob(0.99, 0.14106736));
    setChunkVector(store, second.capsuleId, secondChunk, vectorBlob(0.98, 0.19899749));
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [first.capsuleId] },
      "Summarize controls implementation risk monitoring rollout evidence",
      { topK: 2 },
    );

    expect(outcome.references).toHaveLength(2);
    expect(new Set(outcome.references.map((ref) => String(ref.citation.documentId)))).toEqual(
      new Set(["doc-a", "doc-b"]),
    );
  });

  it.each([null, "l2", "none", "unknown"])(
    "ranks non-unit v37 cosine vectors after reopen with normalization %s",
    async (normalization) => {
      const { store } = getFixture();
      const id = "release-pod" as KnowledgeCapsuleId;
      await seedPod(store, id, [
        { id: "closer", text: "First document" },
        { id: "larger", text: "Second document" },
      ]);
      const { db } = store._internal;
      db.prepare("UPDATE capsules SET embedding_normalization = ? WHERE id = ?").run(
        normalization,
        id,
      );
      // A release writer could leave a missing Pod label beside an L2-labelled row.
      const update = db.prepare(
        "UPDATE vectors SET embedding = ?, embedding_normalization = ? WHERE document_id = ?",
      );
      update.run(vectorBlob(3, 4), normalization ?? "l2", "closer");
      update.run(vectorBlob(5, 12), normalization ?? "l2", "larger");
      const reopened = secondConnection(store);
      try {
        const outcome = await searchVectorsForScope(
          reopened,
          questionAdapter("up"),
          { capsuleIds: [id] },
          normalization === "l2" ? "unrelated query" : "First document",
          { topK: 2 },
        );
        if (normalization !== "l2") {
          expect(outcome.diagnostics.denseCandidateCount).toBe(0);
          expect(outcome.diagnostics.mode).toBe("lexical-degraded");
          expect(outcome.references[0]?.citation.documentId).toBe("closer");
          return;
        }
        // Cosine prefers 3/5 over 5/13 even though the second dot product is larger.
        expect(outcome.diagnostics.denseCandidateCount).toBe(2);
        expect(outcome.references.map((ref) => ref.citation.documentId)).toEqual([
          "closer",
          "larger",
        ]);
      } finally {
        reopened.close();
      }
    },
  );

  it("computes cosine scores bit-identically to the reference single-pass formula", async () => {
    // Locks the cosine fast path (precomputed row norms, `denseRowScore`) to the same ordering
    // as a textbook single-pass cosine formula. A future refactor that silently mis-groups the
    // dot-product/norm terms would flip or tie this ranking and fail here.
    const { store } = getFixture();
    const angles = [1, 0.9, 0.7, 0.3, 0.1];
    const docs = await Promise.all(
      angles.map(async (cos, index) => {
        const sin = Math.sqrt(Math.max(0, 1 - cos * cos));
        const seeded = await seedCapsuleWithVectors(store, {
          capsuleId: "cap-cosine",
          sourceId: "src-cosine",
          documentId: `doc-cosine-${String(index)}`,
          safeDisplayName: `cosine-${String(index)}.md`,
          text: `unrelated filler passage number ${String(index)} with no shared vocabulary`,
          skipCapsule: index > 0,
          skipSource: index > 0,
          unitId: `unit-cosine-${String(index)}`,
          contentHash: String(index).padStart(64, "0"),
          chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
        });
        const chunk = seeded.chunkIds[0];
        if (chunk === undefined) throw new Error("expected seeded chunk");
        setChunkVector(store, seeded.capsuleId, chunk, vectorBlob(cos, sin));
        return { documentId: `doc-cosine-${String(index)}`, cos };
      }),
    );
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome =>
        fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer)),
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: ["cap-cosine" as KnowledgeCapsuleId] },
      "please retrieve the topmost matching entry",
      { topK: docs.length, strategy: "broad" },
    );

    const expectedOrder = [...docs].sort((a, b) => b.cos - a.cos).map((doc) => doc.documentId);
    expect(outcome.references.map((ref) => String(ref.citation.documentId))).toEqual(expectedOrder);
  });
});

describe("searchVectorsForScope — embeddingDegraded", () => {
  it("reranks lexical candidates through the bounded vector service exact path", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-large-lexical",
      text: "treasury evidence controls",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    duplicateFirstVectorRows(store, seeded.capsuleId, 1);
    let embeddingCalls = 0;
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome => {
        if (!isEmbeddingCapabilityProbe(req.input)) embeddingCalls += 1;
        return fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer));
      },
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [seeded.capsuleId] },
      "treasury evidence",
      { topK: 5, maxExactVectorScanRows: 1 },
    );

    expect(embeddingCalls).toBe(1);
    expect(outcome.references).toHaveLength(1);
    expect(outcome.noEvidenceReason).toBeUndefined();
    expect(outcome.diagnostics.mode).toBe("hybrid");
    expect(outcome.diagnostics.denseIndex).toBe("available");
    expect(outcome.diagnostics.vectorIndex.searchMode).toBe("exact");
    expect(outcome.diagnostics.denseCandidateCount).toBeGreaterThan(0);
    expect(outcome.diagnostics.lexicalCandidateCount).toBeGreaterThan(0);
  });

  it("uses the bounded vector service when a caller exact-scan cap is lower", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-large-no-lexical",
      text: "legacy treasury evidence",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    duplicateFirstVectorRows(store, seeded.capsuleId, 1);
    store._internal.db
      .prepare("DELETE FROM chunk_lexical_index WHERE capsule_id = :c")
      .run({ c: String(seeded.capsuleId) });
    let embeddingCalls = 0;
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome => {
        if (!isEmbeddingCapabilityProbe(req.input)) embeddingCalls += 1;
        return fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer));
      },
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [seeded.capsuleId] },
      "treasury evidence",
      { topK: 5, maxExactVectorScanRows: 1 },
    );

    expect(embeddingCalls).toBe(1);
    expect(outcome.references).toHaveLength(1);
    expect(outcome.noEvidenceReason).toBeUndefined();
    expect(outcome.diagnostics.mode).toBe("dense-only");
    expect(outcome.diagnostics.denseIndex).toBe("available");
    expect(outcome.diagnostics.vectorIndex.searchMode).toBe("exact");
    expect(outcome.diagnostics.denseCandidateCount).toBeGreaterThan(0);
    expect(outcome.diagnostics.lexicalIndex).toBe("missing");
  });

  it("applies the exact-scan cap to the filtered source scope instead of the whole capsule", async () => {
    const { store } = getFixture();
    const scoped = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-source-filter-cap",
      sourceId: "src-small",
      documentId: "doc-small",
      contentHash: "1".repeat(64),
      text: "small source treasury evidence",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const large = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-source-filter-cap",
      sourceId: "src-large",
      documentId: "doc-large",
      contentHash: "2".repeat(64),
      text: "large source unrelated evidence",
      unitId: "unit-source-filter-large",
      skipCapsule: true,
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    duplicateFirstVectorRows(store, large.capsuleId, 2, large.sourceId);
    let embeddingCalls = 0;
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome => {
        if (!isEmbeddingCapabilityProbe(req.input)) embeddingCalls += 1;
        return fixedQueryVectorOutcome(req, new Float32Array(vectorBlob(1, 0).buffer));
      },
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [scoped.capsuleId], sourceFilter: [scoped.sourceId] },
      "small source treasury evidence",
      { topK: 5, maxExactVectorScanRows: 1 },
    );

    expect(embeddingCalls).toBe(1);
    expect(outcome.references.length).toBeGreaterThan(0);
    expect(outcome.diagnostics.denseIndex).toBe("available");
    expect(new Set(outcome.references.map((ref) => String(ref.citation.sourceId)))).toEqual(
      new Set(["src-small"]),
    );
  });

  it("fails closed for legacy unverified vectors instead of running dense retrieval", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-legacy",
      identity: LEGACY_EMBEDDING,
      text: "legacy capsule alpha beta gamma",
    });
    store._internal.db
      .prepare("DELETE FROM chunk_lexical_index WHERE capsule_id = :c")
      .run({ c: String(seeded.capsuleId) });
    let embeddingCalls = 0;
    const adapter = scriptedAdapter({
      responder: (): OpenAIEmbeddingOutcome => {
        embeddingCalls += 1;
        return {
          ok: true,
          value: {
            vector: deterministicVector("alpha beta", DEFAULT_EMBEDDING.vectorDimensions),
            modelId: DEFAULT_EMBEDDING.modelId,
          },
        };
      },
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [seeded.capsuleId] },
      "alpha beta",
      { topK: 5 },
    );

    expect(embeddingCalls).toBe(0);
    expect(outcome.references).toHaveLength(0);
    expect(outcome.noEvidenceReason).toBe("incompatible-embedding-identity");
    expect(outcome.diagnostics.lexicalIndex).toBe("missing");
    expect(outcome.diagnostics.embeddingLanes).toEqual([
      expect.objectContaining({
        capsuleIds: ["cap-legacy"],
        status: "identity-incompatible",
        queryEmbeddingRequested: true,
        denseCandidateCount: 0,
      }),
    ]);
  });

  it("keeps lexical fallback when legacy unverified vectors are rejected", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-legacy-lexical",
      identity: LEGACY_EMBEDDING,
      text: "legacy lexical fallback treasury evidence",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    let embeddingCalls = 0;
    const adapter = scriptedAdapter({
      responder: (): OpenAIEmbeddingOutcome => {
        embeddingCalls += 1;
        return {
          ok: true,
          value: {
            vector: deterministicVector(
              "legacy lexical fallback",
              DEFAULT_EMBEDDING.vectorDimensions,
            ),
            modelId: DEFAULT_EMBEDDING.modelId,
          },
        };
      },
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: [seeded.capsuleId] },
      "legacy lexical fallback",
      { topK: 5 },
    );

    expect(embeddingCalls).toBe(0);
    expect(outcome.references).toHaveLength(1);
    expect(outcome.embeddingDegraded).toBe(true);
    expect(outcome.diagnostics.mode).toBe("lexical-degraded");
    expect(outcome.diagnostics.embeddingLanes).toEqual([
      expect.objectContaining({
        capsuleIds: ["cap-legacy-lexical"],
        status: "identity-incompatible",
        denseCandidateCount: 0,
      }),
    ]);
  });

  it("falls back to lexical-degraded retrieval when query embedding fails", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-lexical-degraded",
      text: "lexical degraded treasury evidence",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    const failingAdapter = scriptedAdapter({
      responder: (): OpenAIEmbeddingOutcome => ({ ok: false, kind: "transport" }),
    });

    const outcome = await searchVectorsForScope(
      store,
      failingAdapter,
      { capsuleIds: [seeded.capsuleId] },
      "treasury evidence",
      { topK: 5 },
    );

    expect(outcome.references).toHaveLength(1);
    expect(outcome.embeddingDegraded).toBe(true);
    expect(outcome.diagnostics.mode).toBe("lexical-degraded");
    expect(outcome.diagnostics.denseCandidateCount).toBe(0);
    expect(outcome.diagnostics.lexicalCandidateCount).toBeGreaterThan(0);
  });

  it("sets embeddingDegraded=true when one capsule's embedding fails but another capsule's vectors keep result non-empty", async () => {
    const { store } = getFixture();
    const failingIdentity: EmbeddingModelIdentity = { ...DEFAULT_EMBEDDING, modelId: "model-a" };
    const availableIdentity: EmbeddingModelIdentity = { ...DEFAULT_EMBEDDING, modelId: "model-b" };
    const seededA = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-deg-a",
      sourceId: "src-deg-a",
      documentId: "doc-deg-a",
      identity: failingIdentity,
      text: "alpha beta gamma delta epsilon zeta",
    });
    const seededB = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-deg-b",
      sourceId: "src-deg-b",
      documentId: "doc-deg-b",
      identity: availableIdentity,
      text: "alpha beta gamma delta epsilon zeta",
    });
    const partiallyFailingAdapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome => {
        if (req.modelId === failingIdentity.modelId) return { ok: false, kind: "transport" };
        return {
          ok: true,
          value: {
            vector: deterministicVector(req.input, availableIdentity.vectorDimensions),
            modelId: req.modelId,
          },
        };
      },
    });
    const outcome = await searchVectorsForScope(
      store,
      partiallyFailingAdapter,
      { capsuleIds: [seededA.capsuleId, seededB.capsuleId] },
      "alpha beta",
      { topK: 10 },
    );
    expect(outcome.references.length).toBeGreaterThan(0);
    expect(outcome.embeddingDegraded).toBe(true);
    expect(outcome.noEvidenceReason).toBeUndefined();
  });
});

describe("toScopeInput — single capsule sugar", () => {
  it("wraps a { capsuleId } object into a RetrievalScopeInput", () => {
    const input = toScopeInput({ capsuleId: "cap-a" as KnowledgeCapsuleId });
    expect(input.capsuleIds).toEqual(["cap-a"]);
  });

  it("preserves composed source filters and threads the loaded capsules", () => {
    const threadedCapsules: ComposedRetrievalScope["capsules"] = [];
    const input = toScopeInput({
      capsuleSetId: "set-a" as CapsuleSetId,
      capsuleIds: ["cap-a" as KnowledgeCapsuleId],
      capsules: threadedCapsules,
      sourceIds: ["src-a" as KnowledgeSourceId],
      alwaysQueryCapsuleIds: [],
      sourceRoutingByCapsule: new Map(),
    });
    expect(input.capsuleIds).toEqual(["cap-a"]);
    expect(input.sourceFilter).toEqual(["src-a"]);
    // GEN-PERF-LK-001 — the pre-loaded member metadata rides along by identity.
    expect(input.capsules).toBe(threadedCapsules);
  });
});

describe("searchVectorsForScope — one central embedding model (#4821)", () => {
  const CENTRAL = { modelId: "central-model", provider: "openai-compatible:central" } as const;
  const centralIdentity: EmbeddingModelIdentity = {
    ...DEFAULT_EMBEDDING,
    modelId: CENTRAL.modelId,
    provider: CENTRAL.provider,
  };
  const foreignIdentity: EmbeddingModelIdentity = {
    ...DEFAULT_EMBEDDING,
    modelId: "earlier-model",
    provider: CENTRAL.provider,
  };

  async function seedPair(store: KnowledgeStore): Promise<void> {
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-central",
      sourceId: "src-central",
      documentId: "doc-central",
      identity: centralIdentity,
      text: "The quarterly travel policy covers rail tickets.",
    });
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-foreign",
      sourceId: "src-foreign",
      documentId: "doc-foreign",
      identity: foreignIdentity,
      text: "Zebra rollout checklist names the zebra rollout owner.",
    });
  }

  it("never answers from, or embeds for, a pod indexed with another model", async () => {
    const { store } = getFixture();
    await seedPair(store);
    const embeddedModels: string[] = [];
    const adapter = scriptedAdapter({
      responder: (req): OpenAIEmbeddingOutcome => {
        embeddedModels.push(req.modelId);
        return fixedQueryVectorOutcome(req, deterministicVector(req.input, 1536));
      },
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      { capsuleIds: ["cap-central" as KnowledgeCapsuleId, "cap-foreign" as KnowledgeCapsuleId] },
      "zebra rollout owner",
      { topK: 5, centralEmbeddingModel: CENTRAL },
    );

    expect(outcome.references.map((ref) => String(ref.capsuleId))).not.toContain("cap-foreign");
    expect(embeddedModels).not.toContain("earlier-model");
    expect(outcome.embeddingDegraded).toBe(true);
    const foreignLane = outcome.diagnostics.embeddingLanes?.find((lane) =>
      lane.capsuleIds.map(String).includes("cap-foreign"),
    );
    expect(foreignLane?.status).toBe("identity-incompatible");
    expect(foreignLane?.queryEmbeddingRequested).toBe(false);
  });

  it("records a correlated body-free refusal for each reachable Pod indexed by another model", async () => {
    const events: KnowledgeLogEvent[] = [];
    const store = openKnowledgeStore({
      dbPath: ":memory:",
      logSink: {
        write: (event) => {
          events.push(event);
        },
      },
    });
    const first = "cap-foreign" as KnowledgeCapsuleId;
    const second = "cap-another-foreign" as KnowledgeCapsuleId;
    try {
      await seedPair(store);
      await seedCapsuleWithVectors(store, {
        capsuleId: second,
        sourceId: "src-another-foreign",
        documentId: "doc-another-foreign",
        text: "Private passage text",
        identity: foreignIdentity,
      });
      updateCapsuleDetails(store, second, { displayName: "Private Pod Name" });
      const capsuleIds = ["cap-central" as KnowledgeCapsuleId, first, second];
      const options = {
        topK: 5,
        centralEmbeddingModel: CENTRAL,
        logContext: { correlationId: "query-model-mismatch", parentCorrelationId: "query-parent" },
      };
      const outcome = await searchVectorsForScope(
        store,
        scriptedAdapter(),
        { capsuleIds },
        "private question text",
        options,
      );
      expect(new Set(outcome.diagnostics.refusedCentralEmbeddingCapsuleIds)).toEqual(
        new Set([first, second]),
      );

      await searchVectorsForScope(
        store,
        scriptedAdapter(),
        { capsuleIds, sourceFilter: ["src-central" as KnowledgeSourceId] },
        "private question text",
        options,
      );
      const refusals = events.filter((event) => event.op === "search.central-embedding-refused");
      expect(refusals).toHaveLength(2);
      const digests = refusals.map((event) => {
        const line = formatActivityLogProofLine(event);
        for (const body of [
          first,
          second,
          "Private Pod Name",
          "Private passage text",
          "private question text",
        ]) {
          expect(line).not.toContain(body);
        }
        const proof = expectActivityLogProof("search.central-embedding-refused.line", line);
        expect(proof).toMatchObject({
          correlationId: "query-model-mismatch",
          parentCorrelationId: "query-parent",
          errorKind: "validation-failed",
          refusalReason: "index-model-mismatch",
          refusedPodCount: 2,
        });
        return proof.capsuleIdDigest;
      });
      const expectedDigests = [first, second].map((id) =>
        createHash("sha256").update(id).digest("hex").slice(0, 16),
      );
      expect(new Set(digests)).toEqual(new Set(expectedDigests));
    } finally {
      store.close();
    }
  });

  it("refuses a question to foreign pods alone with the re-index reason", async () => {
    const { store } = getFixture();
    await seedPair(store);

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: ["cap-foreign" as KnowledgeCapsuleId] },
      "zebra rollout owner",
      { topK: 5, centralEmbeddingModel: CENTRAL },
    );

    expect(outcome.references).toEqual([]);
    expect(outcome.noEvidenceReason).toBe("incompatible-embedding-identity");
  });

  it("keeps the admitted pod's own failure ahead of the refused pod's re-index reason", async () => {
    const { store } = getFixture();
    await seedPair(store);
    const failing = scriptedAdapter({
      responder: (): OpenAIEmbeddingOutcome => ({ ok: false, kind: "rate-limited" }),
    });

    const outcome = await searchVectorsForScope(
      store,
      failing,
      { capsuleIds: ["cap-central" as KnowledgeCapsuleId, "cap-foreign" as KnowledgeCapsuleId] },
      "unrelated words nobody wrote",
      { topK: 5, centralEmbeddingModel: CENTRAL },
    );

    expect(outcome.references).toEqual([]);
    expect(outcome.noEvidenceReason).not.toBe("incompatible-embedding-identity");
  });

  it("names re-indexing when the admitted pod has nothing in scope and a refused pod does", async () => {
    const { store } = getFixture();
    await seedPair(store);

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      {
        capsuleIds: ["cap-central" as KnowledgeCapsuleId, "cap-foreign" as KnowledgeCapsuleId],
        sourceFilter: ["src-foreign" as KnowledgeSourceId],
      },
      "zebra rollout owner",
      { topK: 5, centralEmbeddingModel: CENTRAL },
    );

    expect(outcome.references).toEqual([]);
    expect(outcome.noEvidenceReason).toBe("incompatible-embedding-identity");
  });

  it("does not name re-indexing for a refused pod the source filter leaves out", async () => {
    const { store } = getFixture();
    await seedPair(store);

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      {
        capsuleIds: ["cap-central" as KnowledgeCapsuleId, "cap-foreign" as KnowledgeCapsuleId],
        sourceFilter: ["src-elsewhere" as KnowledgeSourceId],
      },
      "zebra rollout owner",
      { topK: 5, centralEmbeddingModel: CENTRAL },
    );

    expect(outcome.references).toEqual([]);
    expect(outcome.noEvidenceReason).not.toBe("incompatible-embedding-identity");
  });

  // CodeRabbit on #4831: an explicitly empty chunk scope reaches no pod, so a refused pod in it
  // must not name re-indexing either.
  it("does not name re-indexing for a refused pod an empty chunk scope leaves out", async () => {
    const { store } = getFixture();
    await seedPair(store);
    const requests: string[] = [];
    const adapter = scriptedAdapter({
      responder: (request): OpenAIEmbeddingOutcome => {
        requests.push(request.input);
        return { ok: false, kind: "timeout" };
      },
    });

    const outcome = await searchVectorsForScope(
      store,
      adapter,
      {
        capsuleIds: ["cap-central" as KnowledgeCapsuleId, "cap-foreign" as KnowledgeCapsuleId],
      },
      "zebra rollout owner",
      { topK: 5, centralEmbeddingModel: CENTRAL, chunkFilter: [] },
    );
    expect(requests).toEqual([]);
    expect(outcome.diagnostics.queryVariantCount).toBe(0);

    expect(outcome.references).toEqual([]);
    expect(outcome.noEvidenceReason).not.toBe("incompatible-embedding-identity");
  });

  // CodeRabbit on #4831: a chunk filter that names only the central pod's chunks still counted the
  // refused pod, so a below-threshold search named re-indexing instead of the threshold.
  it("does not name re-indexing for a refused pod the chunk filter does not reach", async () => {
    const { store } = getFixture();
    const central = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-central",
      sourceId: "src-central",
      documentId: "doc-central",
      identity: centralIdentity,
      text: "The quarterly travel policy covers rail tickets.",
    });
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-foreign",
      sourceId: "src-foreign",
      documentId: "doc-foreign",
      identity: foreignIdentity,
      text: "Zebra rollout checklist names the zebra rollout owner.",
    });

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      {
        capsuleIds: ["cap-central" as KnowledgeCapsuleId, "cap-foreign" as KnowledgeCapsuleId],
      },
      "zebra rollout owner",
      {
        topK: 5,
        minScore: 2,
        centralEmbeddingModel: CENTRAL,
        chunkFilter: central.chunkIds.map(String),
      },
    );

    expect(outcome.references).toEqual([]);
    expect(outcome.noEvidenceReason).toBe("below-min-score");
  });

  it("names re-indexing for a refused pod the chunk filter reaches", async () => {
    const { store } = getFixture();
    await seedCapsuleWithVectors(store, {
      capsuleId: "cap-central",
      sourceId: "src-central",
      documentId: "doc-central",
      identity: centralIdentity,
      text: "The quarterly travel policy covers rail tickets.",
    });
    const foreign = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-foreign",
      sourceId: "src-foreign",
      documentId: "doc-foreign",
      identity: foreignIdentity,
      text: "Zebra rollout checklist names the zebra rollout owner.",
    });

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      {
        capsuleIds: ["cap-central" as KnowledgeCapsuleId, "cap-foreign" as KnowledgeCapsuleId],
      },
      "zebra rollout owner",
      { topK: 5, centralEmbeddingModel: CENTRAL, chunkFilter: foreign.chunkIds.map(String) },
    );

    expect(outcome.references).toEqual([]);
    expect(outcome.noEvidenceReason).toBe("incompatible-embedding-identity");
  });

  it("checks reachability for the refused scope in one query", async () => {
    const { store } = getFixture();
    const included = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-included",
      sourceId: "src-included",
      documentId: "doc-included",
      identity: foreignIdentity,
    });
    const excluded = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-excluded",
      sourceId: "src-excluded",
      documentId: "doc-excluded",
      identity: foreignIdentity,
    });
    const get = vi.spyOn(StatementSync.prototype, "get");
    const all = vi.spyOn(StatementSync.prototype, "all");
    try {
      const outcome = await searchVectorsForScope(
        store,
        scriptedAdapter(),
        {
          capsuleIds: [included.capsuleId, excluded.capsuleId],
        },
        "questions about this document",
        {
          topK: 5,
          centralEmbeddingModel: CENTRAL,
          chunkFilter: included.chunkIds.map(String),
        },
      );
      expect(outcome.noEvidenceReason).toBe("incompatible-embedding-identity");
      expect(outcome.diagnostics.embeddingLanes?.flatMap((lane) => lane.capsuleIds)).toEqual([
        included.capsuleId,
      ]);
      const probes = [...get.mock.contexts, ...all.mock.contexts].filter(
        (statement) =>
          statement instanceof StatementSync &&
          statement.sourceSQL.includes("FROM chunks") &&
          statement.sourceSQL.includes("json_each(:chunk_filter_json)"),
      );
      expect(probes).toHaveLength(1);
    } finally {
      get.mockRestore();
      all.mockRestore();
    }
  });

  it("excludes a refused chunk whose source fails the filter even in a reachable pod", async () => {
    const { store } = getFixture();
    const foreign = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-foreign",
      sourceId: "src-refused",
      documentId: "doc-refused",
      identity: foreignIdentity,
    });
    const inScope = addSourceToCapsule(store, foreign.capsuleId, sampleSourceInput("src-allowed"));
    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      {
        capsuleIds: [foreign.capsuleId],
        sourceFilter: [inScope.id],
      },
      "questions about this document",
      {
        topK: 5,
        centralEmbeddingModel: CENTRAL,
        chunkFilter: foreign.chunkIds.map(String),
      },
    );
    expect(outcome.references).toEqual([]);
    expect(outcome.noEvidenceReason).toBe("no-vectors");
    expect(outcome.diagnostics.embeddingLanes).toEqual([]);
  });

  it("names a refused pod that both the source and the chunk filter reach", async () => {
    const { store } = getFixture();
    const foreign = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-foreign",
      sourceId: "src-refused",
      documentId: "doc-refused",
      identity: foreignIdentity,
    });
    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: [foreign.capsuleId], sourceFilter: [foreign.sourceId] },
      "questions about this document",
      {
        topK: 5,
        centralEmbeddingModel: CENTRAL,
        chunkFilter: foreign.chunkIds.map(String),
      },
    );
    expect(outcome.references).toEqual([]);
    expect(outcome.noEvidenceReason).toBe("incompatible-embedding-identity");
    expect(outcome.diagnostics.embeddingLanes).toHaveLength(1);
  });

  it("answers only from central chunks in a mixed-model chunk filter", async () => {
    const { store } = getFixture();
    const central = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-central",
      sourceId: "src-central",
      documentId: "doc-central",
      identity: centralIdentity,
      text: "rail travel",
    });
    const foreign = await seedCapsuleWithVectors(store, {
      capsuleId: "cap-foreign",
      sourceId: "src-foreign",
      documentId: "doc-foreign",
      identity: foreignIdentity,
      text: "rail travel",
    });
    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      {
        capsuleIds: [central.capsuleId, foreign.capsuleId],
      },
      "rail travel",
      {
        topK: 5,
        centralEmbeddingModel: CENTRAL,
        chunkFilter: [...central.chunkIds, ...foreign.chunkIds].map(String),
      },
    );
    expect(outcome.references.length).toBeGreaterThan(0);
    expect(outcome.references.every((ref) => ref.capsuleId === central.capsuleId)).toBe(true);
    expect(outcome.embeddingDegraded).toBe(true);
    expect(outcome.diagnostics.embeddingLanes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          capsuleIds: [foreign.capsuleId],
          status: "identity-incompatible",
        }),
      ]),
    );
  });

  it("keeps the refused pod out of the keyword lane even when its text matches best", async () => {
    const { store } = getFixture();
    await seedPair(store);
    const transformed: string[] = [];

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: ["cap-foreign" as KnowledgeCapsuleId] },
      "zebra rollout owner",
      {
        topK: 5,
        strategy: "broad",
        centralEmbeddingModel: CENTRAL,
        queryTransformer: {
          rewrite: ({ query }) => {
            transformed.push(query);
            return Promise.resolve([query]);
          },
        },
      },
    );

    expect(outcome.diagnostics.lexicalCandidateCount).toBe(0);
    expect(transformed).toEqual([]);
  });

  it("refuses a pod indexed through another endpoint with the same model name", async () => {
    const { store } = getFixture();
    await seedPair(store);

    const outcome = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: ["cap-central" as KnowledgeCapsuleId] },
      "travel policy rail tickets",
      {
        topK: 5,
        centralEmbeddingModel: { ...CENTRAL, provider: "openai-compatible:elsewhere" },
      },
    );

    expect(outcome.noEvidenceReason).toBe("incompatible-embedding-identity");
  });

  it("checks a known embedding space even when a generic provider cannot pin the endpoint", () => {
    const indexed = { ...CENTRAL, vectorDimensions: 8, vectorMetric: "cosine" as const };
    const legacy = { ...indexed, provider: "openai" };
    expect(embeddingIdentityMatchesCentralModel(legacy, indexed)).toBe(true);
    expect(embeddingIdentityMatchesCentralModel({ ...legacy, vectorDimensions: 9 }, indexed)).toBe(
      false,
    );
    expect(embeddingIdentityMatchesCentralModel({ ...indexed, vectorMetric: "dot" }, indexed)).toBe(
      false,
    );
  });

  it("keeps answering from a pod of the central model, and from legacy-labelled pods", async () => {
    const { store } = getFixture();
    await seedPair(store);

    const central = await searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: ["cap-central" as KnowledgeCapsuleId] },
      "travel policy rail tickets",
      { topK: 5, centralEmbeddingModel: CENTRAL },
    );
    expect(central.references.map((ref) => String(ref.capsuleId))).toContain("cap-central");

    expect(
      embeddingIdentityMatchesCentralModel(
        { modelId: CENTRAL.modelId, provider: "openai" },
        CENTRAL,
      ),
    ).toBe(true);
    expect(
      embeddingIdentityMatchesCentralModel(
        { modelId: "earlier-model", provider: "openai" },
        CENTRAL,
      ),
    ).toBe(false);
  });
});

// FU-1217-03.3: pods on the same embedding model share one lane, and one pod with vectors makes the
// whole lane "searched". The lane names the pods beside it that only keywords could reach.
describe("searchVectorsForScope — pods without vectors in a shared lane", () => {
  const WITH_VECTORS = "cap-with-vectors";
  const WITHOUT_VECTORS = "cap-without-vectors";

  async function sharedLane(
    change: (store: KnowledgeStore) => void,
    options: {
      readonly strategy?: "broad";
      readonly policy?: KnowledgePodModelUsePolicy;
      readonly limited?: true;
    } = {},
  ): Promise<SearchOutcome> {
    const { store } = getFixture();
    for (const capsuleId of [WITH_VECTORS, WITHOUT_VECTORS]) {
      await seedCapsuleWithVectors(store, {
        capsuleId,
        sourceId: `src-${capsuleId}`,
        documentId: `doc-${capsuleId}`,
        text:
          options.limited === true && capsuleId === WITHOUT_VECTORS
            ? "Facilities issue access cards."
            : "treasury controls evidence",
        chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
        ...(capsuleId === WITHOUT_VECTORS && options.policy !== undefined
          ? { modelUsePolicy: options.policy }
          : {}),
      });
    }
    change(store);
    return searchVectorsForScope(
      store,
      scriptedAdapter(),
      { capsuleIds: [WITH_VECTORS, WITHOUT_VECTORS].map((id) => id as KnowledgeCapsuleId) },
      "treasury controls",
      {
        topK: 5,
        ...(options.limited === true
          ? { maxExactVectorScanRows: 1, minScore: 2, vectorIndex: { mode: "disabled" as const } }
          : {}),
        ...(options.strategy === undefined
          ? {}
          : {
              strategy: options.strategy,
              queryTransformer: { rewrite: () => Promise.resolve(["controls evidence"]) },
            }),
      },
    );
  }

  function remove(store: KnowledgeStore, table: "vectors" | "chunk_lexical_index"): void {
    store._internal.db.prepare(`DELETE FROM ${table} WHERE capsule_id = ?`).run(WITHOUT_VECTORS);
  }

  function onlyLane(outcome: SearchOutcome): RetrievalEmbeddingLaneDiagnostics {
    const lanes = outcome.diagnostics.embeddingLanes ?? [];
    expect(lanes).toHaveLength(1);
    const [lane] = lanes;
    if (lane === undefined) throw new Error("Expected one shared lane.");
    expect(lane.status).toBe("searched");
    return lane;
  }

  it("names the pod once, however many wordings of the question ran", async () => {
    const outcome = await sharedLane(
      (store) => {
        remove(store, "vectors");
      },
      { strategy: "broad" },
    );

    expect(outcome.diagnostics.queryVariantCount).toBeGreaterThan(1);
    expect(onlyLane(outcome).keywordOnlyCapsuleIds).toEqual([WITHOUT_VECTORS]);
  });

  it("names no pod when every pod has vectors", async () => {
    const outcome = await sharedLane(() => undefined);

    expect(onlyLane(outcome).keywordOnlyCapsuleIds).toBeUndefined();
  });

  it("reports a completed search by meaning with no matches beside a skipped dense scan", async () => {
    const outcome = await sharedLane(
      (store) => {
        duplicateFirstVectorRows(store, WITHOUT_VECTORS as KnowledgeCapsuleId, 1);
      },
      { limited: true },
    );

    expect(outcome.diagnostics.embeddingLanes).toMatchObject([
      { status: "degraded", denseCandidateCount: 0, denseSearchRan: true },
    ]);
  });

  it("does not name an empty pod, which holds nothing to miss", async () => {
    const outcome = await sharedLane((store) => {
      remove(store, "vectors");
      remove(store, "chunk_lexical_index");
    });

    expect(onlyLane(outcome).keywordOnlyCapsuleIds).toBeUndefined();
  });

  it("does not name a pod whose policy keeps its keywords from being searched", async () => {
    const outcome = await sharedLane(
      (store) => {
        remove(store, "vectors");
      },
      {
        policy: sealedLocalPodModelUsePolicy(),
      },
    );

    expect(onlyLane(outcome).keywordOnlyCapsuleIds).toBeUndefined();
  });
});
