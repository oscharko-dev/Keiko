import { describe, expect, it } from "vitest";

import { JACCARD_DEFAULT } from "./_constants.js";
import { makeRecord, must, userScope } from "./_support.js";
import { findDuplicateClusters } from "./dedupe.js";

describe("findDuplicateClusters - grouping by exact body match", () => {
  it("groups two records with identical bodies (same scope and type)", () => {
    const a = makeRecord({ id: "m-1", body: "use tabs not spaces" });
    const b = makeRecord({ id: "m-2", body: "use tabs not spaces", createdAt: a.createdAt + 1 });
    const clusters = findDuplicateClusters([a, b], JACCARD_DEFAULT);
    expect(clusters).toHaveLength(1);
    expect(must(clusters[0]).members.map((m) => m.id)).toEqual(["m-1", "m-2"]);
  });

  it("returns no clusters for a single record (singletons are not clusters)", () => {
    expect(findDuplicateClusters([makeRecord()], JACCARD_DEFAULT)).toEqual([]);
  });

  it("returns no clusters for two records with no similarity at all", () => {
    const a = makeRecord({ id: "m-1", body: "alpha beta gamma" });
    const b = makeRecord({ id: "m-2", body: "xyz qrs tuv", createdAt: a.createdAt + 1 });
    expect(findDuplicateClusters([a, b], JACCARD_DEFAULT)).toEqual([]);
  });
});

describe("findDuplicateClusters - grouping by normalized body match", () => {
  it("groups two records whose bodies differ only by punctuation and case", () => {
    const a = makeRecord({ id: "m-1", body: "Use tabs, not spaces." });
    const b = makeRecord({ id: "m-2", body: "use tabs not spaces", createdAt: a.createdAt + 1 });
    const clusters = findDuplicateClusters([a, b], JACCARD_DEFAULT);
    expect(clusters).toHaveLength(1);
    expect(must(clusters[0]).members.map((m) => m.id)).toEqual(["m-1", "m-2"]);
  });
});

describe("findDuplicateClusters - grouping by Jaccard similarity over bigrams", () => {
  it("groups two records when bigram Jaccard is at or above threshold", () => {
    const body = "the build tool always prefers tabs over spaces for all source files";
    const a = makeRecord({ id: "m-1", body });
    // Tiny edit -> very high Jaccard. Should cluster at 0.85 default.
    const b = makeRecord({
      id: "m-2",
      body: "the build tool always prefers tabs over spaces for all source file",
      createdAt: a.createdAt + 1,
    });
    const clusters = findDuplicateClusters([a, b], JACCARD_DEFAULT);
    expect(clusters).toHaveLength(1);
  });

  it("does NOT group two records when bigram Jaccard is below threshold", () => {
    const a = makeRecord({ id: "m-1", body: "user prefers tabs" });
    const b = makeRecord({
      id: "m-2",
      body: "the deploy pipeline runs in europe-west",
      createdAt: a.createdAt + 1,
    });
    expect(findDuplicateClusters([a, b], JACCARD_DEFAULT)).toEqual([]);
  });
});

describe("findDuplicateClusters - semantic embedding signal", () => {
  it.each([
    ["I chose cork for the walls", "I chose slate for the floor"],
    ["Ich wähle Kork an den Wänden", "Ich wähle Schiefer am Boden"],
  ])("keeps distinct decisions apart even when their embeddings coincide (%s)", (first, second) => {
    const a = makeRecord({ id: "m-a", body: first, type: "decision" });
    const b = makeRecord({ id: "m-b", body: second, type: "decision" });
    const exact = makeRecord({ id: "m-exact", body: first, type: "decision" });
    const clusters = findDuplicateClusters([a, b, exact], JACCARD_DEFAULT, {
      semanticSimilarityThreshold: 0.9,
      embeddingFor: () => ({ vector: [1, 0], modelId: "fixture" }),
    });
    expect(clusters.map((group) => group.members.map((member) => member.id))).toEqual([
      ["m-a", "m-exact"],
    ]);
  });

  it("groups semantic paraphrases when lexical similarity is below the Jaccard floor", () => {
    const a = makeRecord({ id: "m-1", body: "deployment target is the Berlin workspace" });
    const b = makeRecord({
      id: "m-2",
      body: "ship releases to the German operations environment",
      createdAt: a.createdAt + 1,
    });
    expect(findDuplicateClusters([a, b], 0.99)).toEqual([]);
    const embeddings = new Map([
      [
        "m-1",
        { vector: [1, 0], modelId: "mem-embed", provider: "test", metric: "cosine" as const },
      ],
      [
        "m-2",
        { vector: [0.96, 0.28], modelId: "mem-embed", provider: "test", metric: "cosine" as const },
      ],
    ]);
    const clusters = findDuplicateClusters([a, b], 0.99, {
      semanticSimilarityThreshold: 0.9,
      embeddingFor: (id) => embeddings.get(id),
    });
    expect(clusters).toHaveLength(1);
    expect(must(clusters[0]).evidence?.map((item) => item.kind)).toContain("semantic-similarity");
  });

  it("forms transitive clusters by comparing against every member, not only the canonical", () => {
    const a = makeRecord({ id: "m-a", body: "alpha production notebook", createdAt: 100 });
    const b = makeRecord({ id: "m-b", body: "beta production runner", createdAt: 200 });
    const c = makeRecord({ id: "m-c", body: "gamma release checklist", createdAt: 300 });
    const embeddings = new Map([
      ["m-a", { vector: [1, 0], modelId: "mem-embed", provider: "test" }],
      ["m-b", { vector: [0.95, 0.31], modelId: "mem-embed", provider: "test" }],
      ["m-c", { vector: [0.8, 0.6], modelId: "mem-embed", provider: "test" }],
    ]);
    const clusters = findDuplicateClusters([a, b, c], 1, {
      semanticSimilarityThreshold: 0.9,
      embeddingFor: (id) => embeddings.get(id),
    });
    expect(clusters).toHaveLength(1);
    expect(must(clusters[0]).members.map((member) => member.id)).toEqual(["m-a", "m-b", "m-c"]);
  });
});

describe("findDuplicateClusters - scope and type partitioning", () => {
  it("does NOT merge across different scope kinds", () => {
    const a = makeRecord({ id: "m-1", body: "same body", scope: userScope("u-1") });
    const b = makeRecord({
      id: "m-2",
      body: "same body",
      scope: { kind: "workspace", workspaceId: "w-1" as never },
      createdAt: a.createdAt + 1,
    });
    expect(findDuplicateClusters([a, b], JACCARD_DEFAULT)).toEqual([]);
  });

  it("does NOT merge across different scope coordinates (same kind)", () => {
    const a = makeRecord({ id: "m-1", body: "same body", scope: userScope("u-1") });
    const b = makeRecord({
      id: "m-2",
      body: "same body",
      scope: userScope("u-2"),
      createdAt: a.createdAt + 1,
    });
    expect(findDuplicateClusters([a, b], JACCARD_DEFAULT)).toEqual([]);
  });

  it("does NOT merge across different types (same scope)", () => {
    const a = makeRecord({ id: "m-1", body: "same body", type: "preference" });
    const b = makeRecord({
      id: "m-2",
      body: "same body",
      type: "semantic-fact",
      createdAt: a.createdAt + 1,
    });
    expect(findDuplicateClusters([a, b], JACCARD_DEFAULT)).toEqual([]);
  });
});

describe("findDuplicateClusters - deterministic ordering", () => {
  it("returns clusters with members sorted oldest-first (createdAt ASC, id ASC tiebreak)", () => {
    const a = makeRecord({ id: "m-b", body: "same body", createdAt: 100 });
    const b = makeRecord({ id: "m-a", body: "same body", createdAt: 100 });
    const c = makeRecord({ id: "m-c", body: "same body", createdAt: 50 });
    const clusters = findDuplicateClusters([a, b, c], JACCARD_DEFAULT);
    expect(must(clusters[0]).members.map((m) => m.id)).toEqual(["m-c", "m-a", "m-b"]);
  });

  it("returns the same clusters regardless of input order (input shuffle)", () => {
    const a = makeRecord({ id: "m-1", body: "same body", createdAt: 10 });
    const b = makeRecord({ id: "m-2", body: "same body", createdAt: 20 });
    const c = makeRecord({ id: "m-3", body: "other thing entirely", createdAt: 30 });
    const c1 = findDuplicateClusters([a, b, c], JACCARD_DEFAULT);
    const c2 = findDuplicateClusters([c, b, a], JACCARD_DEFAULT);
    expect(c1).toEqual(c2);
  });
});

describe("findDuplicateClusters - input immutability", () => {
  it("does not mutate input array or member records", () => {
    const a = Object.freeze(makeRecord({ id: "m-1", body: "x" }));
    const b = Object.freeze(makeRecord({ id: "m-2", body: "x", createdAt: a.createdAt + 1 }));
    const input = Object.freeze([a, b]);
    expect(() => findDuplicateClusters(input, JACCARD_DEFAULT)).not.toThrow();
  });
});
