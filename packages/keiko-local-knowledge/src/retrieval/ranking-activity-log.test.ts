// Every Knowledge Pod search leaves one body-free line about how its passages were ranked.

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";

import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import type { KnowledgeLogEvent } from "../knowledge-log.js";
import { openKnowledgeStore, type KnowledgeStore } from "../store.js";
import { searchVectorsForScope, questionAdapter, seedPod, type PodDocument } from "./_support.js";
import { MAX_JOINT_COUNTS } from "./lexical-scope.js";
import { MAX_SCAN_ROWS } from "./exact-lexical-scan.js";
import type { SearchOutcome } from "./scoped-vector-search.js";
import { VECTOR_INDEX_CHANGED_DURING_SEARCH, type VectorIndexOptions } from "./vector-index.js";

const OP = "search.knowledge-pod.ranked";

let events: KnowledgeLogEvent[];
let store: KnowledgeStore;

beforeEach(() => {
  events = [];
  store = openKnowledgeStore({
    dbPath: ":memory:",
    logSink: { write: (event) => void events.push(event) },
  });
});

afterEach(() => {
  store.close();
});

async function ask(
  question: string,
  embeddings: "up" | "down" = "up",
  pod = "pod-private",
  vectorIndex?: VectorIndexOptions,
): Promise<SearchOutcome> {
  return searchVectorsForScope(
    store,
    questionAdapter(embeddings),
    { capsuleIds: [pod as KnowledgeCapsuleId] },
    question,
    {
      topK: 3,
      ...(vectorIndex === undefined ? {} : { vectorIndex }),
      logContext: { correlationId: "ranked-question", parentCorrelationId: "ranked-parent" },
    },
  );
}

function rankedLine(): { readonly line: string; readonly proof: Record<string, unknown> } {
  const ranked = events.filter((event) => event.op === OP);
  expect(ranked).toHaveLength(1);
  const [event] = ranked;
  if (event === undefined) throw new Error("expected one ranking line");
  const line = formatActivityLogProofLine(event);
  return { line, proof: expectActivityLogProof("search.knowledge-pod.ranked.line", line) };
}

describe(OP, () => {
  it("counts what each ranking rule did and names nothing of the question or the passages", async () => {
    await seedPod(store, "pod-private", [
      { id: "doc-secret", text: "ZX-9 Zentrion rollout", similarity: 0.5 },
      { id: "doc-other", text: "rollout of the harbour plan", similarity: 0.9 },
    ]);

    const outcome = await ask("ZX-9 rollout zebra");

    const { line, proof } = rankedLine();
    expect(proof).toMatchObject({
      correlationId: "ranked-question",
      parentCorrelationId: "ranked-parent",
      retrievalMode: "hybrid",
      retrievalStrategy: "exact",
      lexicalIndex: "available",
      admittedPodCount: 1,
      refusedPodCount: 0,
      returnedPassageCount: outcome.references.length,
      denseCandidateCount: 2,
      exactTermPassageCount: 1,
      exactReadAtBoundCount: 0,
      rareExactTermCount: 1,
      failedLexicalPassCount: 0,
    });
    expect(proof.excessiveGroupCount).toBe(0);
    expect(proof.weightedTermGroupCount).toBeGreaterThan(0);
    // One count for the scope and one per term group, however many passes read them.
    expect(proof.lexicalCountQueryCount).toBe(Number(proof.weightedTermGroupCount) + 1);
    for (const body of ["pod-private", "doc-secret", "ZX-9", "zx-9", "Zentrion", "zebra"]) {
      expect(line).not.toContain(body);
    }
  });

  it("bounds keyword counts for an unusually long list of identifiers", async () => {
    await seedPod(store, "pod-private", [{ id: "doc-private", text: "ZX-9 rollout" }]);
    const identifiers = Array.from({ length: 64 }, (_, index) => `QA-${String(index)}`);
    const result = await ask(["ZX-9", ...identifiers].join(" "));
    expect(result.references).toHaveLength(1);
    const { proof } = rankedLine();
    expect(proof.weightedTermGroupCount).toBeGreaterThan(12);
    expect(proof.weightedTermGroupCount).toBeLessThanOrEqual(24);
    expect(proof.lexicalCountQueryCount).toBeLessThanOrEqual(25);
  });

  it("counts each keyword group once across a multi-pod scope", async () => {
    await seedPod(store, "pod-left", [{ id: "doc-left", text: "ZX-9 rollout" }]);
    await seedPod(store, "pod-right", [{ id: "doc-right", text: "Other rollout notes" }]);
    await searchVectorsForScope(
      store,
      questionAdapter("up"),
      { capsuleIds: ["pod-left", "pod-right"] as KnowledgeCapsuleId[] },
      "ZX-9 rollout zebra",
      { topK: 3, logContext: { correlationId: "ranked-question" } },
    );
    const { proof } = rankedLine();
    expect(proof.admittedPodCount).toBe(2);
    expect(proof.weightedTermGroupCount).toBeGreaterThan(0);
    expect(proof.lexicalCountQueryCount).toBe(Number(proof.weightedTermGroupCount) + 1);
  });

  it("counts a vector index superseded by a refresh even when the fallback finds evidence", async () => {
    await seedPod(store, "pod-private", [{ id: "doc-private", text: "ZX-9 rollout" }]);
    const outcome = await ask("ZX-9", "up", "pod-private", {
      adapter: {
        searchCapsule: () =>
          Promise.resolve({
            ok: false,
            candidates: [],
            sawDimensionCompatible: false,
            sawIdentityIncompatible: false,
            diagnostics: {
              provider: "usearch",
              status: "fallback-unavailable",
              reason: VECTOR_INDEX_CHANGED_DURING_SEARCH,
            },
          }),
      },
    });
    expect(outcome.references.length).toBeGreaterThan(0);
    const { line, proof } = rankedLine();
    expect(proof).toMatchObject({
      correlationId: "ranked-question",
      vectorRefreshFallbackCount: 1,
    });
    expect(line).not.toContain("doc-private");
  });

  // FU-1217-02.7: comparing a passage's text with the question is the costly part of the ranking.
  it("compares no more passages with the question when a pod grows", async () => {
    const holders = (count: number): PodDocument[] =>
      Array.from({ length: count }, (_, i) => ({
        id: `doc-${String(i)}`,
        text: `ZX-9 rollout note ${String(i)}`,
      }));
    const weighed: unknown[] = [];
    for (const [pod, count] of [
      ["pod-small", MAX_SCAN_ROWS],
      ["pod-large", 2 * MAX_SCAN_ROWS],
    ] as const) {
      await seedPod(store, pod, holders(count));
      events = [];
      await ask("ZX-9 rollout zebra", "up", pod);
      const { proof } = rankedLine();
      weighed.push(proof.weighedPassageCount);
      expect(proof.exactReadAtBoundCount).toBe(1);
    }

    expect(weighed[0]).toBeGreaterThan(0);
    expect(weighed[1]).toBeLessThanOrEqual(Number(weighed[0]) + 1);
  });

  it("counts a shared topic once across candidates and lifts only the identifier", async () => {
    await seedPod(store, "pod-private", [
      { id: "doc-match", text: "zephyr" },
      { id: "doc-first", text: "release checklist deployment review approval" },
      { id: "doc-second", text: "release checklist deployment review approval again" },
      { id: "doc-other", text: "parking schedule" },
    ]);
    await ask("release checklist deployment review approval zephyr");
    const { proof } = rankedLine();
    expect(proof.weightRaisedPassageCount).toBe(1);
    // One scope count, one per group and one shared intersection for both topical rows.
    expect(proof.lexicalCountQueryCount).toBe(Number(proof.weightedTermGroupCount) + 2);
  });

  it("bounds intersection reads across distinct partial matches", async () => {
    const words = [
      "release",
      "checklist",
      "deployment",
      "review",
      "approval",
      "schedule",
      "budget",
    ];
    const pairs = words.flatMap((first, index) =>
      words.slice(index + 1).map((second) => ({
        id: `doc-${first}-${second}`,
        text: `${first} ${second}`,
      })),
    );
    await seedPod(store, "pod-private", pairs);
    await ask(words.join(" "));
    const { proof } = rankedLine();
    expect(proof.weighedPassageCount).toBeGreaterThan(MAX_JOINT_COUNTS);
    expect(
      Number(proof.lexicalCountQueryCount) - Number(proof.weightedTermGroupCount) - 1,
    ).toBeLessThanOrEqual(MAX_JOINT_COUNTS);
  });

  it("counts what the rarity, tie and dense-leader rules decided", async () => {
    // Both identifier passages stay ahead of the dense lane's best, which holds no word of the
    // question, and only how much of the question they hold orders the two.
    await seedPod(store, "pod-private", [
      { id: "doc-dense", text: "harbour", similarity: 0.99 },
      { id: "doc-a", text: "ZX-9 rollout", similarity: 0.9 },
      { id: "doc-b", text: "ZX-9 plan", similarity: 0.8 },
      { id: "doc-c", text: "plan", similarity: 0.1 },
      { id: "doc-d", text: "plan of", similarity: 0.1 },
    ]);

    await ask("ZX-9 rollout plan");

    expect(rankedLine().proof).toMatchObject({
      exactTermPassageCount: 2,
      weightRaisedPassageCount: 2,
      heldShareTieCount: 1,
      denseLeaderLiftCount: 0,
      denseLeaderLiftWithheldCount: 1,
    });
  });

  it("says why a search returned nothing", async () => {
    await seedPod(store, "pod-private", [{ id: "doc-other", text: "harbour plan" }]);

    const outcome = await ask("zebra", "down");

    expect(outcome.references).toEqual([]);
    expect(rankedLine().proof).toMatchObject({
      returnedPassageCount: 0,
      noEvidenceReason: "embedding-failed",
    });
  });

  it("warns with a closed error kind when the keyword index cannot be read", async () => {
    await seedPod(store, "pod-private", [
      { id: "doc-other", text: "harbour plan", similarity: 0.9 },
    ]);
    store._internal.db.exec("DROP TABLE chunk_lexical_fts");

    const outcome = await ask("harbour plan");

    expect(outcome.references).toHaveLength(1);
    const { line, proof } = rankedLine();
    expect(proof).toMatchObject({
      level: "warn",
      errorKind: "unavailable",
      lexicalIndex: "query-error",
      failedLexicalPassCount: 1,
      lexicalFailureKind: "ERR_SQLITE_ERROR",
      retrievalMode: "dense-only",
    });
    expect(line).not.toContain("chunk_lexical_fts");
  });
});
