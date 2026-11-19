import { describe, expect, it } from "vitest";

import type { MemoryId, MemoryRecord } from "@oscharko-dev/keiko-contracts/memory";

import { buildRecord, memoryId, userScope } from "./_support.js";
import { retrieveMemoryContext } from "./retrieve.js";
import type { MemoryQueryPort, MemoryRetrievalRequest } from "./types.js";

const NOW = 30 * 86_400_000;

// Three paraphrases of one fact outrank two complementary facts on the same topic.
const BODIES = {
  p1: "The audit review takes place in room Sycamore.",
  p2: "The audit review is held in room Sycamore.",
  p3: "Room Sycamore hosts the audit review.",
  budget: "The audit budget was approved on Monday.",
  owner: "The audit owner is the finance team.",
} as const;
type Key = keyof typeof BODIES;
const ORDER: readonly Key[] = ["p1", "p2", "p3", "budget", "owner"];

const VECTORS: Readonly<Record<Key, readonly number[]>> = {
  p1: [1, 0, 0],
  p2: [0.99, 0.01, 0],
  p3: [0.98, 0.02, 0],
  budget: [0, 1, 0],
  owner: [0, 0, 1],
};

function idOf(ids: ReadonlyMap<Key, MemoryId>, key: Key): MemoryId {
  const id = ids.get(key);
  if (id === undefined) throw new Error(`missing fixture id ${key}`);
  return id;
}

function store(): { port: MemoryQueryPort; ids: ReadonlyMap<Key, MemoryId> } {
  const ids = new Map<Key, MemoryId>();
  const records: MemoryRecord[] = ORDER.map((key, at) => {
    const id = memoryId(`near-dup-${key}`);
    ids.set(key, id);
    return buildRecord({
      id,
      body: BODIES[key],
      updatedAt: NOW - at * 1_000,
      createdAt: NOW - at * 1_000,
    });
  });
  return { port: { listByScope: () => records }, ids };
}

function request(
  ids: ReadonlyMap<Key, MemoryId>,
  overrides: Partial<MemoryRetrievalRequest> = {},
): MemoryRetrievalRequest {
  // Descending semantic scores in ORDER, so the rank order is the paraphrases first.
  const semanticById = new Map(ORDER.map((key, at) => [idOf(ids, key), 0.9 - at * 0.05]));
  return {
    scopes: [userScope()],
    nowMs: NOW,
    queryText: "audit review",
    maxIncluded: 3,
    semanticById,
    ...overrides,
  };
}

function embeddings(ids: ReadonlyMap<Key, MemoryId>): Map<MemoryId, Float32Array> {
  return new Map(ORDER.map((key) => [idOf(ids, key), Float32Array.from(VECTORS[key])]));
}

function suppliedKeys(
  ids: ReadonlyMap<Key, MemoryId>,
  included: readonly { memoryId: MemoryId }[],
): Key[] {
  return included.map((item) => ORDER.find((key) => idOf(ids, key) === item.memoryId) ?? "p1");
}

describe("retrieveMemoryContext — near-duplicate guard", () => {
  it("control: without embeddings the paraphrases take the slots in rank order", () => {
    const { port, ids } = store();
    const result = retrieveMemoryContext(request(ids), port);
    expect(suppliedKeys(ids, result.included)).toEqual(["p1", "p2", "p3"]);
    expect(result.nearDuplicateDeferredCount).toBeUndefined();
  });

  it("supplies the complementary facts before the second and third paraphrase", () => {
    const { port, ids } = store();
    const result = retrieveMemoryContext(request(ids, { embeddingById: embeddings(ids) }), port);
    expect(suppliedKeys(ids, result.included)).toEqual(["p1", "budget", "owner"]);
    expect(result.nearDuplicateDeferredCount).toBe(2);
  });

  it("reports a count of zero when the guard ran and deferred nothing", () => {
    const { port, ids } = store();
    const distinct = new Map(
      [...embeddings(ids).keys()].map((id, at) => [
        id,
        Float32Array.from({ length: 5 }, (_, axis) => (axis === at ? 1 : 0)),
      ]),
    );
    const result = retrieveMemoryContext(request(ids, { embeddingById: distinct }), port);
    expect(result.nearDuplicateDeferredCount).toBe(0);
    expect(suppliedKeys(ids, result.included)).toEqual(["p1", "p2", "p3"]);
  });

  it("honours a request threshold above the paraphrases' cosine", () => {
    const { port, ids } = store();
    const result = retrieveMemoryContext(
      request(ids, { embeddingById: embeddings(ids), nearDuplicateCosine: 1 }),
      port,
    );
    expect(suppliedKeys(ids, result.included)).toEqual(["p1", "p2", "p3"]);
    expect(result.nearDuplicateDeferredCount).toBe(0);
  });

  it("does not put a deferred paraphrase back ahead of the facts it was deferred for", () => {
    const { port, ids } = store();
    const result = retrieveMemoryContext(
      request(ids, { embeddingById: embeddings(ids), maxIncluded: 5 }),
      port,
    );
    expect(suppliedKeys(ids, result.included)).toEqual(["p1", "budget", "owner", "p2", "p3"]);
  });
});
