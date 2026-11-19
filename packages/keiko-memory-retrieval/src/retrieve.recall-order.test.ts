import { describe, expect, it } from "vitest";

import type { MemoryId, MemoryRecord } from "@oscharko-dev/keiko-contracts/memory";

import { buildRecord, memoryId, userScope } from "./_support.js";
import { rankMemories } from "./ranking.js";
import { retrieveMemoryContext } from "./retrieve.js";
import { cosineSimilarity } from "./similarity.js";
import {
  DEFAULT_RANKING_WEIGHTS,
  type MemoryQueryPort,
  type MemoryRetrievalRequest,
} from "./types.js";

const NOW = 30 * 86_400_000;

// Five memories about one topic; the top three have near-identical vectors (cosine above 0.99 to
// the question and to each other), the others are related but different.
const BODIES = [
  "The audit review takes place in room Sycamore.",
  "The audit review is held in room Sycamore.",
  "Room Sycamore hosts the audit review.",
  "The audit budget was approved on Monday.",
  "The audit owner is the finance team.",
] as const;
const VECTORS: readonly (readonly number[])[] = [
  [1, 0, 0],
  [0.99, 0.01, 0],
  [0.98, 0.02, 0],
  [0.6, 0.8, 0],
  [0.5, 0, 0.87],
];
const QUERY_VECTOR = Float32Array.from([1, 0, 0]);

function fixture(): {
  records: MemoryRecord[];
  semanticById: Map<MemoryId, number>;
  embeddingById: Map<MemoryId, Float32Array>;
} {
  const semanticById = new Map<MemoryId, number>();
  const embeddingById = new Map<MemoryId, Float32Array>();
  const records = BODIES.map((body, at) => {
    const id = memoryId(`recall-order-${String(at)}`);
    const vector = Float32Array.from(VECTORS[at] ?? []);
    semanticById.set(id, cosineSimilarity(QUERY_VECTOR, vector));
    embeddingById.set(id, vector);
    return buildRecord({ id, body, updatedAt: NOW - at * 1_000, createdAt: NOW - at * 1_000 });
  });
  return { records, semanticById, embeddingById };
}

describe("retrieveMemoryContext — recall order (no diversity stage, #4228)", () => {
  it("supplies the memories in exactly the ranked order, near-identical vectors included", () => {
    const { records, semanticById, embeddingById } = fixture();
    const request: MemoryRetrievalRequest = {
      scopes: [userScope()],
      nowMs: NOW,
      queryText: "audit review",
      maxIncluded: 5,
      semanticById,
      fusion: "rrf",
    };
    const ranked = rankMemories(records, {
      nowMs: NOW,
      queryText: "audit review",
      weights: DEFAULT_RANKING_WEIGHTS,
      semanticById,
      fusion: "rrf",
    }).map((entry) => entry.memoryId);
    // The vectors ride along as an extra property the request type no longer has; they must stay
    // ignored. A reorder that came back (the removed MMR stage) would pull a distinct memory ahead of
    // the second and third near-identical one and change this order.
    const result = retrieveMemoryContext(
      { ...request, embeddingById },
      { listByScope: () => records },
    );
    expect(result.included.map((entry) => entry.memoryId)).toEqual(ranked);
    expect(result.included.slice(0, 3).map((entry) => String(entry.memoryId))).toEqual(
      ["0", "1", "2"].map((at) => `recall-order-${at}`),
    );
  });

  it("ignores the retired diversity fields (removed with the diversity stage) exactly as any unknown request field", () => {
    const { records, semanticById, embeddingById } = fixture();
    const plain: MemoryRetrievalRequest = {
      scopes: [userScope()],
      nowMs: NOW,
      queryText: "audit review",
      maxIncluded: 5,
      semanticById,
    };
    const retired = {
      ...plain,
      mmrLambda: 0.7,
      embeddingById,
    };
    const port: MemoryQueryPort = { listByScope: () => records };
    expect(retrieveMemoryContext(retired, port).included).toEqual(
      retrieveMemoryContext(plain, port).included,
    );
  });
});
