// Tests for `runGroundedAnswer` (Epic #189, Issue #200). The runner is wiring, so the
// tests pin the *composition* with the real retrieval layer (#199) plus a fake generator:
//   * Happy path: retrieval produces N refs ⇒ generator is invoked ⇒ citations attached.
//   * No-evidence: retrieval returns noEvidence ⇒ generator is NEVER called.
//   * Cancellation: an aborted signal propagates to the generator (retrieval forwards
//     the same signal to the embedding adapter).
//
// We seed real vectors via the retrieval `_support.ts` helpers so the test exercises the
// production retrieval path end-to-end. A fake generator is used so we can assert on
// whether it was called and pin the answer string.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";

import { freshStore, sampleCapsuleInput } from "../_support.js";
import { createCapsule } from "../capsule-lifecycle.js";
import {
  deterministicVector,
  questionAdapter,
  scriptedAdapter,
  seedCapsuleWithVectors,
  seedPod,
} from "../retrieval/_support.js";
import type { KnowledgeStore } from "../store.js";

import { runGroundedAnswer } from "./grounded-answer-runner.js";
import type { AnswerGenerator, AnswerGeneratorInput, ConversationGroundedQuery } from "./types.js";

interface Fixture {
  readonly store: KnowledgeStore;
  readonly cleanup: () => void;
}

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

function fakeGenerator(text: string): AnswerGenerator & {
  readonly calls: AnswerGeneratorInput[];
} {
  const calls: AnswerGeneratorInput[] = [];
  const generator = {
    calls,
    generate: async (input: AnswerGeneratorInput): Promise<string> => {
      calls.push(input);
      return Promise.resolve(text);
    },
  };
  return generator;
}

describe("runGroundedAnswer — happy path", () => {
  it("invokes the generator with the assembled pack and attaches citations", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-a" });
    const generator = fakeGenerator("Found evidence [1] and [2].");
    const query: ConversationGroundedQuery = {
      conversationId: "conv-1",
      capsuleId: seeded.capsuleId,
      text: "alpha beta",
    };
    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
      },
      query,
    );
    expect(result.noEvidence).toBe(false);
    expect(result.answer).toBe("Found evidence [1] and [2].");
    expect(result.references.length).toBeGreaterThan(0);
    expect(generator.calls).toHaveLength(1);
    expect(generator.calls[0]?.pack.counts.totalReferences).toBe(result.references.length);
    expect(result.citations.length).toBeGreaterThanOrEqual(1);
    expect(result.pack.scope.capsuleIds).toContain(seeded.capsuleId);
  });

  it("integrates retrieval, generation, and citation attachment end-to-end", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-b" });
    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: fakeGenerator("Found grounded evidence [1]."),
      },
      {
        conversationId: "conv-2",
        capsuleId: seeded.capsuleId,
        text: "alpha",
      },
    );
    expect(result.noEvidence).toBe(false);
    expect(result.answer).toContain("Found");
    expect(result.citations.length).toBeGreaterThan(0);
  });

  it("keeps generation-only context out of retrieval and reranking queries", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-memory" });
    const retrievalInputs: string[] = [];
    const transformedQueries: string[] = [];
    const generator = fakeGenerator("Found grounded evidence [1].");
    const query: ConversationGroundedQuery = {
      conversationId: "conv-memory",
      capsuleId: seeded.capsuleId,
      text: "alpha",
      strategy: "broad",
      answerQuestion: "User question:\nalpha\n\nIncluded memory context:\nUse pnpm.",
    };

    await runGroundedAnswer(
      {
        retrieval: {
          store,
          centralEmbeddingModel: undefined,
          embeddingAdapter: scriptedAdapter({
            responder: (request) => {
              retrievalInputs.push(request.input);
              return {
                ok: true,
                value: {
                  vector: deterministicVector(request.input, 3),
                  modelId: "text-embedding-test",
                },
              };
            },
          }),
          queryTransformer: {
            rewrite: (request) => {
              transformedQueries.push(request.query);
              return Promise.resolve([request.query]);
            },
          },
        },
        answerGenerator: generator,
        referenceReranker: {
          rerank: (input) => {
            expect(input.query.text).toBe("alpha");
            return Promise.resolve({
              references: input.references,
              diagnostics: {
                status: "applied",
                candidateCount: input.references.length,
                documentCount: input.references.length,
                keptCount: input.references.length,
              },
            });
          },
        },
      },
      query,
    );

    expect(transformedQueries).toEqual(["alpha"]);
    expect(retrievalInputs.join("\n")).not.toContain("Use pnpm");
    expect(generator.calls[0]?.query.answerQuestion).toContain("Use pnpm");
  });

  // PR #3678 review: a window-fitted prompt carries only the highest-ranked references. A marker
  // naming a reference the prompt did not carry must not attach as supported evidence.
  it("resolves markers only against the references the fitted prompt carried", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-fitted" });
    let carried: readonly AnswerGeneratorInput["references"][number][] = [];
    const generator: AnswerGenerator = {
      generate: (input) => {
        carried = input.references.slice(0, 1);
        return Promise.resolve("The prompt evidence says so [1], and so does the rest [3].");
      },
      promptReferences: () => carried,
    };
    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
      },
      { conversationId: "conv-fitted", capsuleId: seeded.capsuleId, text: "alpha beta" },
    );
    expect(result.references.length).toBeGreaterThanOrEqual(3);
    expect(result.citations.map((citation) => citation.index)).toEqual([1]);
  });

  // PR #4831 review: a passage an in-turn follow-up search returned is citable under the number
  // the search gave it, after the prompt's own references.
  it("attaches a marker that names a passage a follow-up search returned", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-follow-up-cite" });
    let carried: readonly AnswerGeneratorInput["references"][number][] = [];
    let found: AnswerGeneratorInput["references"][number] | undefined;
    const generator: AnswerGenerator = {
      generate: (input) => {
        carried = input.references.slice(0, 1);
        found = input.references[2];
        return Promise.resolve("The prompt evidence says so [1], the search found more [2].");
      },
      promptReferences: () => carried,
      citableReferences: () => (found === undefined ? carried : [...carried, found]),
    };
    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
      },
      { conversationId: "conv-follow-up-cite", capsuleId: seeded.capsuleId, text: "alpha beta" },
    );
    expect(result.citations.map((citation) => citation.index)).toEqual([1, 2]);
    expect(result.citations[1]?.reference.chunkId).toBe(found?.chunkId);
  });

  it("keeps the completed answer when the generator has no call left for a repair (#4179)", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-no-repair-slot" });
    const calls: AnswerGeneratorInput[] = [];
    const generator: AnswerGenerator = {
      generate: (input) => {
        calls.push(input);
        return calls.length === 1
          ? Promise.resolve("Every requirement, read with a tool, without a marker.")
          : Promise.reject(new Error("synthesis attempt grant is exhausted"));
      },
      repairAvailable: () => false,
    };

    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
      },
      { conversationId: "conv-no-repair-slot", capsuleId: seeded.capsuleId, text: "alpha" },
    );

    expect(calls).toHaveLength(1);
    expect(result.answer).toBe("Every requirement, read with a tool, without a marker.");
    expect(result.citations).toHaveLength(0);
    expect(result.citationRepair).toBe("skipped-budget");
  });

  // #4173: after the Epic was created the turn regenerated its "Epic KER-3 created" answer for
  // 94 seconds to add document citations. A report of a sent tool change is kept as written.
  it("keeps an answer that reports a sent tool change without a citation repair", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-tool-action" });
    const calls: AnswerGeneratorInput[] = [];
    const generator: AnswerGenerator = {
      generate: (input) => {
        calls.push(input);
        return Promise.resolve("The Epic was created in Jira.");
      },
      repairAvailable: () => true,
      reportsToolAction: () => true,
    };

    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
      },
      { conversationId: "conv-tool-action", capsuleId: seeded.capsuleId, text: "alpha" },
    );

    expect(calls).toHaveLength(1);
    expect(result.answer).toBe("The Epic was created in Jira.");
    expect(result.citationRepair).toBe("skipped-tool-action");
  });

  it("keeps the completed answer when the repair is refused at admission (S11 of #4173)", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-repair-refused" });
    const refusal = new Error("input grant exhausted");
    const calls: AnswerGeneratorInput[] = [];
    const generator: AnswerGenerator = {
      generate: (input): Promise<string> => {
        calls.push(input);
        return calls.length === 1
          ? Promise.resolve("A finished answer without a marker.")
          : Promise.reject(refusal);
      },
      repairRefused: (error) => error === refusal,
    };

    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
      },
      { conversationId: "conv-repair-refused", capsuleId: seeded.capsuleId, text: "alpha" },
    );

    expect(calls).toHaveLength(2);
    expect(result.answer).toBe("A finished answer without a marker.");
    expect(result.citationRepair).toBe("skipped-budget");
  });

  it("still fails the turn on a repair error that is no refusal", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-repair-broken" });
    let calls = 0;
    const generator: AnswerGenerator = {
      generate: (): Promise<string> => {
        calls += 1;
        return calls === 1
          ? Promise.resolve("A finished answer without a marker.")
          : Promise.reject(new Error("provider failed"));
      },
      repairRefused: () => false,
    };

    await expect(
      runGroundedAnswer(
        {
          retrieval: {
            store,
            embeddingAdapter: scriptedAdapter(),
            centralEmbeddingModel: undefined,
          },
          answerGenerator: generator,
        },
        { conversationId: "conv-repair-broken", capsuleId: seeded.capsuleId, text: "alpha" },
      ),
    ).rejects.toThrow("provider failed");
  });

  it("retries once with citationRepair when the model omits markers", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-repair" });
    const calls: AnswerGeneratorInput[] = [];
    const answers = ["Found the activation detail without a marker.", "Found the detail [1]."];
    const generator: AnswerGenerator = {
      generate: (input) => {
        calls.push(input);
        return Promise.resolve(answers[Math.min(calls.length - 1, answers.length - 1)] ?? "");
      },
    };

    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
      },
      {
        conversationId: "conv-repair",
        capsuleId: seeded.capsuleId,
        text: "alpha",
      },
    );

    expect(calls).toHaveLength(2);
    expect(calls[0]?.citationRepair).toBeUndefined();
    expect(calls[1]?.citationRepair).toBe(true);
    expect(result.answer).toBe("Found the detail [1].");
    expect(result.citations.length).toBeGreaterThan(0);
    expect(result.citationRepair).toBe("applied");
  });

  it("keeps the complete answer when the citation repair is cut at its output limit (S12 of #4173)", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-repair-cut" });
    const answers = [
      "The complete coverage matrix, all rows, without a marker.",
      "Rows 1 to 3 [1]",
    ];
    const complete = [true, false];
    let calls = 0;
    const generator: AnswerGenerator = {
      generate: () => Promise.resolve(answers[calls++] ?? ""),
      lastAnswerComplete: () => complete[calls - 1] ?? true,
    };

    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
      },
      { conversationId: "conv-repair-cut", capsuleId: seeded.capsuleId, text: "alpha" },
    );

    expect(calls).toBe(2);
    expect(result.answer).toBe("The complete coverage matrix, all rows, without a marker.");
    expect(result.citations).toHaveLength(0);
    expect(result.citationRepair).toBe("rejected-truncated");
  });

  it("keeps the complete answer when the citation repair still cites nothing (S12 of #4173)", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-repair-uncited" });
    const answers = ["The complete answer without a marker.", "A shorter answer, still unmarked."];
    let calls = 0;
    const generator: AnswerGenerator = {
      generate: () => Promise.resolve(answers[calls++] ?? ""),
      lastAnswerComplete: () => true,
    };

    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
      },
      { conversationId: "conv-repair-uncited", capsuleId: seeded.capsuleId, text: "alpha" },
    );

    expect(calls).toBe(2);
    expect(result.answer).toBe("The complete answer without a marker.");
    expect(result.citationRepair).toBe("rejected-uncited");
  });

  it("applies a cited repair of a first answer that was itself cut at its limit (S12 of #4173)", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-repair-after-cut" });
    const answers = ["The first answer, cut before", "The repaired answer [1]."];
    const complete = [false, true];
    let calls = 0;
    const generator: AnswerGenerator = {
      generate: () => Promise.resolve(answers[calls++] ?? ""),
      lastAnswerComplete: () => complete[calls - 1] ?? true,
    };

    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
      },
      { conversationId: "conv-repair-after-cut", capsuleId: seeded.capsuleId, text: "alpha" },
    );

    expect(result.answer).toBe("The repaired answer [1].");
    expect(result.citationRepair).toBe("applied");
  });

  it("forces citation repair for a long no-evidence refusal that would otherwise match a skip pattern (KEIKO-0275)", async () => {
    // KEIKO-0275: shouldRepairMissingCitations short-circuits to `return true` at the
    // > 240-char length gate BEFORE the NO_EVIDENCE_REPAIR_SKIP_PATTERNS check even runs.
    // A long enumerated refusal that mentions "no evidence found" therefore still triggers
    // a repair round trip. This pin locks that ordering: reducing the length gate below the
    // compacted length would let the pattern skip win and drop the second generator call.
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-long-refusal" });
    const longRefusal =
      "No evidence found in the selected sources because " +
      "the query terms did not match any indexed passage ".repeat(4);
    expect(longRefusal.replace(/\s+/g, " ").trim().length).toBeGreaterThan(240);
    const calls: AnswerGeneratorInput[] = [];
    const answers = [longRefusal, "No evidence found [1]."];
    const generator: AnswerGenerator = {
      generate: (input) => {
        calls.push(input);
        return Promise.resolve(answers[Math.min(calls.length - 1, answers.length - 1)] ?? "");
      },
    };
    await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
      },
      { conversationId: "conv-long-refusal", capsuleId: seeded.capsuleId, text: "alpha" },
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]?.citationRepair).toBeUndefined();
    expect(calls[1]?.citationRepair).toBe(true);
  });

  it("forces citation repair when the generator returns an empty answer (KEIKO-0275)", async () => {
    // KEIKO-0275: the `compact.length === 0` half of the same length gate. An empty answer
    // with non-empty references must be retried with citationRepair: true instead of being
    // published as a citation-less blank. AnswerGenerator is a general interface — the
    // runner cannot rely on ModelGatewayAnswerGenerator's own empty-content guard.
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-empty-answer" });
    const calls: AnswerGeneratorInput[] = [];
    const answers = ["", "Found the detail [1]."];
    const generator: AnswerGenerator = {
      generate: (input) => {
        calls.push(input);
        return Promise.resolve(answers[Math.min(calls.length - 1, answers.length - 1)] ?? "");
      },
    };
    await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
      },
      { conversationId: "conv-empty-answer", capsuleId: seeded.capsuleId, text: "alpha" },
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]?.citationRepair).toBeUndefined();
    expect(calls[1]?.citationRepair).toBe(true);
  });

  it("does not force citation repair for short no-evidence refusals", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-refusal" });
    const generator = fakeGenerator("No evidence found in the selected sources.");

    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
      },
      {
        conversationId: "conv-refusal",
        capsuleId: seeded.capsuleId,
        text: "alpha",
      },
    );

    expect(generator.calls).toHaveLength(1);
    expect(result.answer).toBe("No evidence found in the selected sources.");
    expect(result.citations).toEqual([]);
  });

  it("does not force citation repair for a natural German refusal", async () => {
    // The stock skip list only knew "keine Evidenz/Belege/Hinweise", so this refusal was treated
    // as an answer that forgot its markers and cost a second, useless generation.
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-german-refusal" });
    const refusal =
      "In den bereitgestellten Dokumenten wurden keine Informationen oder Vorgaben zur Java-Version gefunden.";
    const generator = fakeGenerator(refusal);

    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
      },
      { conversationId: "conv-german-refusal", capsuleId: seeded.capsuleId, text: "alpha" },
    );

    expect(generator.calls).toHaveLength(1);
    expect(result.answer).toBe(refusal);
    expect(result.citations).toEqual([]);
  });

  it("keeps a weak-overlap citation attached and reports how many were weak", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-weak-overlap" });
    const generator = fakeGenerator("Die Anwendungen nutzen eine aktuelle Laufzeit [1].");

    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
        citationFaithfulness: { excerptForReference: () => "Java runtime baseline: JDK 17." },
      },
      { conversationId: "conv-weak-overlap", capsuleId: seeded.capsuleId, text: "alpha" },
    );

    expect(generator.calls).toHaveLength(1);
    expect(result.citations.map((entry) => entry.marker)).toEqual(["[1]"]);
    expect(result.citations[0]?.lexicalSupport).toBe("weak");
    expect(result.weakCitationCount).toBe(1);
  });

  it("applies the optional reference reranker before generation and citation attachment", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-rerank" });
    const generator = fakeGenerator("Reranked evidence [1].");
    const seenOriginal: string[][] = [];
    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
        referenceReranker: {
          rerank: (input) => {
            seenOriginal.push(input.references.map((ref) => String(ref.chunkId)));
            return Promise.resolve({
              references: [...input.references].reverse(),
              diagnostics: {
                status: "applied",
                candidateCount: input.references.length,
                documentCount: input.references.length,
                keptCount: input.references.length,
              },
            });
          },
        },
      },
      {
        conversationId: "conv-rerank",
        capsuleId: seeded.capsuleId,
        text: "alpha beta",
        topK: 3,
      },
    );

    expect(result.noEvidence).toBe(false);
    expect(seenOriginal[0]?.length).toBeGreaterThan(1);
    expect(generator.calls[0]?.references.map((ref) => String(ref.chunkId))).toEqual(
      [...(seenOriginal[0] ?? [])].reverse(),
    );
    expect(result.citations[0]?.reference.chunkId).toBe(result.references[0]?.chunkId);
    expect(result.reranker?.status).toBe("applied");
  });
});

describe("runGroundedAnswer — prompt-only follow-up search (#4799)", () => {
  function scriptedGenerator(replies: readonly string[]): AnswerGenerator & {
    readonly calls: AnswerGeneratorInput[];
  } {
    const calls: AnswerGeneratorInput[] = [];
    return {
      calls,
      generate: async (input: AnswerGeneratorInput): Promise<string> => {
        calls.push(input);
        return Promise.resolve(replies[calls.length - 1] ?? "unscripted");
      },
    };
  }

  it("searches the same scope with the model's words and cites the passages it then saw", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-a" });
    const generator = scriptedGenerator(["SEARCH: kappa lambda", "Found it [1]."]);
    // Each wording lands exactly on a different seeded chunk vector.
    const target: Readonly<Record<string, string>> = {
      "alpha beta": "chunk-0-cap-a",
      "kappa lambda": "chunk-9-cap-a",
    };
    const embeddingAdapter = scriptedAdapter({
      responder: (request) => ({
        ok: true,
        value: {
          vector: deterministicVector(target[request.input] ?? request.input, 3),
          modelId: "text-embedding-test",
        },
      }),
    });
    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter, centralEmbeddingModel: undefined },
        answerGenerator: generator,
        followUpSearch: { maxSearches: 1, redactQuery: (query) => query },
      },
      { conversationId: "conv-1", capsuleId: seeded.capsuleId, text: "alpha beta", topK: 1 },
    );
    expect(generator.calls).toHaveLength(2);
    expect(generator.calls[0]?.followUpSearchInstruction).toContain("SEARCH:");
    expect(generator.calls[1]?.followUpSearchInstruction).toContain("No further search");
    const first = generator.calls[0]?.references.map((entry) => entry.chunkId) ?? [];
    const answered = generator.calls[1]?.references.map((entry) => entry.chunkId) ?? [];
    expect(answered).toHaveLength(first.length + 1);
    expect(answered.slice(1)).toEqual(first);
    expect(result.references.map((entry) => entry.chunkId)).toEqual(answered);
    expect(result.citations[0]?.reference.chunkId).toBe(answered[0]);
    expect(result.followUpSearch).toEqual({
      searchCount: 1,
      addedReferenceCount: 1,
      outcome: "answered-after-search",
    });
  });

  // No passage reaches the score floor for the question, so only Keiko's assessment may answer.
  it("lets the model search with its own words when the question found nothing", async () => {
    const { store } = getFixture();
    await seedPod(store, "cap-a", [{ id: "doc-a", text: "Notice period: 14 days", similarity: 0 }]);
    const generator = scriptedGenerator(["SEARCH: notice period", "It is 14 days [1]."]);
    const deps = {
      retrieval: {
        store,
        embeddingAdapter: questionAdapter("up"),
        centralEmbeddingModel: undefined,
      },
      answerGenerator: generator,
      followUpSearch: { maxSearches: 1, redactQuery: (text: string): string => text },
    };
    const query = {
      conversationId: "conv-1",
      capsuleId: "cap-a" as KnowledgeCapsuleId,
      text: "how long until termination",
      minScore: 0.5,
      ownAssessment: "allowed" as const,
    };

    const result = await runGroundedAnswer(deps, query);

    expect(generator.calls[0]?.references).toEqual([]);
    expect(result.noEvidence).toBe(false);
    expect(result.reason).toBeUndefined();
    expect(result.citations.map((entry) => String(entry.citation.documentId))).toEqual(["doc-a"]);
    expect(result.followUpSearch?.outcome).toBe("answered-after-search");
  });

  it("offers the search for a pod that keeps embeddings local and orders what it finds", async () => {
    const { store } = getFixture();
    const standard = standardPodModelUsePolicy();
    const documents = ["Holiday days: 30", "Holiday days carry over", "Holiday days are paid"];
    await seedPod(
      store,
      "cap-local",
      documents.map((text, i) => ({ id: `doc-${String(i)}`, text })),
      { ...standard, operations: { ...standard.operations, externalEmbeddings: "deny" } },
    );
    const generator = scriptedGenerator(["SEARCH: holiday days", "It is 30 [1]."]);
    const reranked: number[] = [];

    const result = await runGroundedAnswer(
      {
        retrieval: {
          store,
          embeddingAdapter: questionAdapter("up"),
          centralEmbeddingModel: undefined,
        },
        answerGenerator: generator,
        followUpSearch: { maxSearches: 1, windowSize: 2, redactQuery: (query) => query },
        referenceReranker: {
          rerank: ({ references }) => {
            reranked.push(references.length);
            return Promise.resolve({
              references,
              diagnostics: {
                status: "unavailable",
                candidateCount: references.length,
                documentCount: references.length,
                keptCount: references.length,
              },
            });
          },
        },
      },
      {
        conversationId: "conv-1",
        capsuleId: "cap-local" as KnowledgeCapsuleId,
        text: "vacation entitlement",
        ownAssessment: "allowed",
      },
    );

    expect(generator.calls[0]?.followUpSearchInstruction).toContain("SEARCH:");
    expect(reranked).toEqual([3]);
    // The window of two takes one new passage; the unranked order is reported with the answer.
    expect(result.references).toHaveLength(1);
    expect(result.reranker?.status).toBe("unavailable");
  });

  it("offers no search where the scope holds nothing to search", async () => {
    const { store } = getFixture();
    createCapsule(store, sampleCapsuleInput({ id: "cap-empty" as KnowledgeCapsuleId }));
    const generator = scriptedGenerator(["From general knowledge."]);

    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
        followUpSearch: { maxSearches: 2, redactQuery: (query) => query },
      },
      {
        conversationId: "conv-1",
        capsuleId: "cap-empty" as KnowledgeCapsuleId,
        text: "alpha",
        ownAssessment: "allowed",
      },
    );

    expect(result.noEvidence).toBe(true);
    expect(generator.calls.map((call) => call.followUpSearchInstruction)).toEqual([undefined]);
  });

  it("offers no search to a caller that did not enable it", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-a" });
    const generator = scriptedGenerator(["Answer [1]."]);
    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
      },
      { conversationId: "conv-1", capsuleId: seeded.capsuleId, text: "alpha beta" },
    );
    expect(generator.calls[0]?.followUpSearchInstruction).toBeUndefined();
    expect(result.followUpSearch).toBeUndefined();
  });

  it("never offers the search on a citation repair", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-a" });
    const generator = scriptedGenerator(["An answer without markers.", "Repaired [1]."]);
    await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
        followUpSearch: { maxSearches: 2, redactQuery: (query) => query },
      },
      { conversationId: "conv-1", capsuleId: seeded.capsuleId, text: "alpha beta" },
    );
    expect(generator.calls).toHaveLength(2);
    expect(generator.calls[1]?.citationRepair).toBe(true);
    expect(generator.calls[1]?.followUpSearchInstruction).toBeUndefined();
  });
});

describe("runGroundedAnswer — no-evidence short-circuit", () => {
  it("does not call the generator when query has no scope", async () => {
    const { store } = getFixture();
    const generator = vi.fn((): Promise<string> => Promise.resolve("should not be called"));
    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: { generate: generator },
      },
      { conversationId: "conv-3", text: "alpha" },
    );
    expect(result.noEvidence).toBe(true);
    expect(result.reason).toBe("no-scope");
    expect(result.answer).toBe("");
    expect(result.citations).toEqual([]);
    expect(generator).not.toHaveBeenCalled();
  });

  it("does not call the generator on empty-query path", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-c" });
    const generator = vi.fn((): Promise<string> => Promise.resolve("should not be called"));
    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: { generate: generator },
      },
      { conversationId: "conv-4", capsuleId: seeded.capsuleId, text: "   " },
    );
    expect(result.noEvidence).toBe(true);
    expect(result.reason).toBe("empty-query");
    expect(generator).not.toHaveBeenCalled();
  });

  it("uses explicit answer-only context without turning it into source evidence", async () => {
    const { store } = getFixture();
    const generator = vi.fn((): Promise<string> => Promise.resolve("You prefer pnpm."));
    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: { generate: generator },
      },
      {
        conversationId: "conv-memory-only",
        text: "What package manager do I prefer?",
        answerQuestion:
          "User question:\nWhat package manager do I prefer?\n\nIncluded memory context:\nUse pnpm.",
        answerOnlyContextAvailable: true,
      },
    );

    expect(generator).toHaveBeenCalledOnce();
    expect(result.answer).toBe("You prefer pnpm.");
    expect(result.noEvidence).toBe(true);
    expect(result.answerOnlyContextUsed).toBe(true);
    expect(result.references).toEqual([]);
    expect(result.citations).toEqual([]);
  });
});

// PR #3678 (ADR-0144): Keiko's own, labelled assessment beside the source-backed part.
describe("runGroundedAnswer — own assessment", () => {
  it("splits an allowed assessment off and holds only the source part to citations", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-assess-a" });
    const generator = fakeGenerator(
      "Found evidence [1].\n\n<assessment>My own assessment: use Java 21.</assessment>",
    );
    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
      },
      {
        conversationId: "conv-assess-a",
        capsuleId: seeded.capsuleId,
        text: "alpha",
        ownAssessment: "allowed",
      },
    );

    expect(result.answer).toBe("Found evidence [1].");
    expect(result.ownAssessment).toBe("My own assessment: use Java 21.");
    expect(result.citations.map((citation) => citation.index)).toEqual([1]);
    expect(result.noEvidence).toBe(false);
  });

  it("does not repair citations for an answer that is Keiko's assessment alone", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-assess-b" });
    const generator = fakeGenerator("<assessment>My own assessment: Java 21.</assessment>");
    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
      },
      {
        conversationId: "conv-assess-b",
        capsuleId: seeded.capsuleId,
        text: "alpha",
        ownAssessment: "allowed",
      },
    );

    expect(generator.calls).toHaveLength(1);
    expect(result.answer).toBe("");
    expect(result.ownAssessment).toBe("My own assessment: Java 21.");
  });

  it("does not repair an assessment-only answer that the operator deliberately neutralized", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-assess-disabled-only" });
    const generator = fakeGenerator("<assessment>General learned recommendation.</assessment>");
    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
      },
      {
        conversationId: "conv-assess-disabled-only",
        capsuleId: seeded.capsuleId,
        text: "alpha",
        ownAssessment: "disabled",
      },
    );
    expect(generator.calls).toHaveLength(1);
    expect(result.answer).toBe("");
    expect(result.ownAssessment).toBeUndefined();
    expect(result.ownAssessmentNeutralized).toBe(true);
  });

  // PR #3678 review (P1): a disabled block is dropped, never promoted to source-backed text that
  // its citations and the judge would not cover.
  it("drops an assessment the policy disables and says so", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-assess-c" });
    const generator = fakeGenerator(
      "Found evidence [1]. <assessment>Use Java 21.</assessment><assessment>MFA is mandatory.</assessment>",
    );
    const result = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
      },
      { conversationId: "conv-assess-c", capsuleId: seeded.capsuleId, text: "alpha" },
    );

    expect(result.answer).toBe("Found evidence [1].");
    expect(result.ownAssessment).toBeUndefined();
    expect(result.ownAssessmentNeutralized).toBe(true);
  });

  it("asks the model without evidence only when the assessment is allowed", async () => {
    const { store } = getFixture();
    const allowed = fakeGenerator("<assessment>Hello! How can I help?</assessment>");
    const disabled = fakeGenerator("should not be called");
    const query = { conversationId: "conv-assess-d", text: "Hello" };
    const withAssessment = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: allowed,
      },
      { ...query, ownAssessment: "allowed" },
    );
    const withoutAssessment = await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: disabled,
      },
      query,
    );

    expect(allowed.calls).toHaveLength(1);
    expect(withAssessment).toMatchObject({
      answer: "",
      ownAssessment: "Hello! How can I help?",
      noEvidence: true,
      references: [],
    });
    expect(withAssessment.answerOnlyContextUsed).toBeUndefined();
    expect(disabled.calls).toHaveLength(0);
    expect(withoutAssessment.noEvidence).toBe(true);
  });
});

describe("runGroundedAnswer — generator rejection propagation", () => {
  it("rejects with the same error when the generator rejects", async () => {
    // RED: without this test the propagation path was untested. GREEN: runGroundedAnswer
    // does not catch the generator's rejection — it propagates naturally via the awaited
    // `deps.answerGenerator.generate(...)` call.
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-rej" });
    const boom = new Error("generator exploded");
    const rejectingGenerator: AnswerGenerator = {
      generate: (): Promise<string> => Promise.reject(boom),
    };
    await expect(
      runGroundedAnswer(
        {
          retrieval: {
            store,
            embeddingAdapter: scriptedAdapter(),
            centralEmbeddingModel: undefined,
          },
          answerGenerator: rejectingGenerator,
        },
        { conversationId: "conv-rej", capsuleId: seeded.capsuleId, text: "alpha" },
      ),
    ).rejects.toBe(boom);
  });
});

describe("runGroundedAnswer — cancellation", () => {
  it("forwards the AbortSignal to the generator", async () => {
    const { store } = getFixture();
    const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-d" });
    const generator = fakeGenerator("ok [1]");
    const controller = new AbortController();
    await runGroundedAnswer(
      {
        retrieval: { store, embeddingAdapter: scriptedAdapter(), centralEmbeddingModel: undefined },
        answerGenerator: generator,
        signal: controller.signal,
      },
      { conversationId: "conv-5", capsuleId: seeded.capsuleId, text: "alpha" },
    );
    expect(generator.calls[0]?.signal).toBe(controller.signal);
  });
});
