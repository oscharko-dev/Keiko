// Tests for the prompt-only follow-up search (#4799): the one-line request grammar, the merge of
// new passages, and the budget and stop rule of the loop.

import { describe, expect, it } from "vitest";

import type {
  CitationReference,
  KnowledgeCapsuleId,
  RetrievalReference,
} from "@oscharko-dev/keiko-contracts";

import { isNoEvidenceAnswerText } from "@oscharko-dev/keiko-contracts/runtime/no-evidence-answer";

import { assembleGroundedContext } from "../retrieval/context-pack-assembler.js";
import { DEFAULT_RETRIEVAL_TOP_K, type RetrievalResult } from "../retrieval/types.js";
import {
  FOLLOW_UP_SEARCH_QUERY_MAX_CHARS,
  FOLLOW_UP_SEARCH_SPENT_INSTRUCTION,
  FOLLOW_UP_SEARCH_SPENT_UNCITED_INSTRUCTION,
  followUpSearchInstruction,
  answerWithFollowUpSearch,
  mergeFollowUpReferences,
  parseFollowUpSearchRequest,
  type FollowUpSearchPorts,
} from "./follow-up-search.js";
import type { AnswerGeneratorInput } from "./types.js";

function reference(chunk: string): RetrievalReference {
  const citation: CitationReference = {
    documentId: `doc-${chunk}` as CitationReference["documentId"],
    capsuleId: "cap" as KnowledgeCapsuleId,
    sourceId: "src" as CitationReference["sourceId"],
    chunkId: chunk as CitationReference["chunkId"],
    safeDisplayName: `display-${chunk}`,
  };
  return {
    chunkId: chunk as RetrievalReference["chunkId"],
    capsuleId: "cap" as KnowledgeCapsuleId,
    score: 0.9,
    citation,
  };
}

function retrieval(chunks: readonly string[]): RetrievalResult {
  const result: RetrievalResult = {
    references: chunks.map(reference),
    noEvidence: chunks.length === 0,
  };
  return result;
}

function initialInput(chunks: readonly string[]): AnswerGeneratorInput {
  const references = chunks.map(reference);
  return {
    query: { conversationId: "conv-1", text: "What is the notice period?" },
    references,
    pack: assembleGroundedContext(references),
  };
}

interface ScriptedPorts extends FollowUpSearchPorts {
  readonly generated: AnswerGeneratorInput[];
  readonly searched: string[];
}

function scripted(
  replies: readonly string[],
  found: Readonly<Record<string, readonly string[]>>,
  maxSearches = 2,
): ScriptedPorts {
  const generated: AnswerGeneratorInput[] = [];
  const searched: string[] = [];
  return {
    maxSearches,
    generated,
    searched,
    generate: async (input): Promise<string> => {
      generated.push(input);
      return Promise.resolve(replies[generated.length - 1] ?? "unscripted");
    },
    search: async (text): Promise<RetrievalResult> => {
      searched.push(text);
      return Promise.resolve(retrieval(found[text] ?? []));
    },
    aborted: () => false,
  };
}

function chunksOf(input: AnswerGeneratorInput | undefined): readonly string[] {
  return (input?.references ?? []).map((entry) => entry.chunkId);
}

describe("parseFollowUpSearchRequest", () => {
  it.each([
    ["> SEARCH: notice", "notice"],
    ["- SEARCH: notice", "notice"],
    ["* **SEARCH:** notice", "notice"],
    ["+ SEARCH: notice", "notice"],
    ["SEARCH: termination notice", "termination notice"],
    ["search:   Kündigungsfrist  ", "Kündigungsfrist"],
    ["`SEARCH: notice period`", "notice period"],
    ['SEARCH: "notice period"', "notice period"],
    ["  Search :notice\n", "notice"],
    ["**SEARCH:** notice period", "notice period"],
  ])("reads %j as a search for %j", (reply, words) => {
    expect(parseFollowUpSearchRequest(reply)).toBe(words);
  });

  it.each([
    ["an answer", "The notice period is three months [1]."],
    ["a request inside prose", "I need more. SEARCH: notice period"],
    ["a second line", "SEARCH: notice period\nThe answer is [1]."],
    ["empty words", "SEARCH:   "],
    ["one character", "SEARCH: a"],
    ["no colon", "SEARCH notice period"],
    ["words over the bound", `SEARCH: ${"x".repeat(FOLLOW_UP_SEARCH_QUERY_MAX_CHARS + 1)}`],
  ])("does not read %s as a search", (_name, reply) => {
    expect(parseFollowUpSearchRequest(reply)).toBeUndefined();
  });

  it("accepts words exactly at the bound", () => {
    const words = "y".repeat(FOLLOW_UP_SEARCH_QUERY_MAX_CHARS);
    expect(parseFollowUpSearchRequest(`SEARCH: ${words}`)).toBe(words);
  });
});

describe("mergeFollowUpReferences", () => {
  it("puts new passages first", () => {
    const merged = mergeFollowUpReferences(["a", "b"].map(reference), ["c", "d"].map(reference));
    expect(merged.added).toBe(2);
    expect(merged.references.map((entry) => entry.chunkId)).toEqual(["c", "d", "a", "b"]);
  });

  it("keeps at least half of the window for the passages shown before", () => {
    const previous = Array.from({ length: DEFAULT_RETRIEVAL_TOP_K }, (_v, i) => `old-${String(i)}`);
    const found = Array.from({ length: DEFAULT_RETRIEVAL_TOP_K }, (_v, i) => `new-${String(i)}`);
    const merged = mergeFollowUpReferences(previous.map(reference), found.map(reference));
    const half = Math.ceil(DEFAULT_RETRIEVAL_TOP_K / 2);
    expect(merged.added).toBe(half);
    expect(merged.references).toHaveLength(DEFAULT_RETRIEVAL_TOP_K);
    expect(merged.references.slice(half).map((entry) => entry.chunkId)).toEqual(
      previous.slice(0, DEFAULT_RETRIEVAL_TOP_K - half),
    );
  });
});

describe("answerWithFollowUpSearch", () => {
  it("keeps the first citation when search returns a duplicate", async () => {
    const first = reference("new");
    const ports = {
      ...scripted(["SEARCH: words", "Answer [1]."], {}),
      search: async (): Promise<RetrievalResult> =>
        Promise.resolve({ references: [first, { ...first, score: 0.1 }], noEvidence: false }),
    };
    const result = await answerWithFollowUpSearch(ports, initialInput(["old"]));
    expect(result.answerInput.references[0]).toBe(first);
    expect(result.summary.addedReferenceCount).toBe(1);
  });

  it("recognizes reordered search words without changing the dispatched query", async () => {
    const ports = scripted(["SEARCH: two one", "SEARCH: One, TWO!", "Answer."], {
      "two one": ["new"],
    });
    const result = await answerWithFollowUpSearch(ports, initialInput(["old"]));
    expect(ports.searched).toEqual(["two one"]);
    expect(result.summary.outcome).toBe("stopped-no-new-evidence");
  });

  const SIXTEEN = Array.from({ length: 16 }, (_v, i) => `old-${String(i)}`);

  it("orders new passages against the model's words before the window takes its half", async () => {
    // The search ranks the answering passage last, behind more passages than half a window takes.
    const found = [...Array.from({ length: 9 }, (_v, i) => `near-${String(i)}`), "answering"];
    const reranked: [string, readonly string[]][] = [];
    const ports = {
      ...scripted(["SEARCH: words", "Answer [1]."], { words: ["old-0", ...found] }, 1),
      windowSize: 16,
      rerank: async (
        text: string,
        references: readonly RetrievalReference[],
      ): Promise<readonly RetrievalReference[]> => {
        reranked.push([text, references.map((entry) => entry.chunkId)]);
        return Promise.resolve([...references].reverse());
      },
    };

    const settled = await answerWithFollowUpSearch(ports, initialInput(SIXTEEN));

    // Only passages the model has not been sent are worth a reranker's time.
    expect(reranked).toEqual([["words", found]]);
    expect(chunksOf(settled.answerInput)[0]).toBe("answering");
    expect(settled.summary.addedReferenceCount).toBe(8);
  });

  it("keeps the whole window the answer may carry when the question itself found little", async () => {
    const found = Array.from({ length: 20 }, (_v, i) => `new-${String(i)}`);
    const ports = {
      ...scripted(["SEARCH: words", "Answer [1]."], { words: found }, 1),
      windowSize: 16,
    };

    const settled = await answerWithFollowUpSearch(ports, initialInput(["a", "b"]));

    expect(chunksOf(settled.answerInput)).toEqual([...found.slice(0, 8), "a", "b"]);
  });

  it("drops the weakest passages of a full window, not the question's best ones", async () => {
    const first = Array.from({ length: 8 }, (_v, i) => `one-${String(i)}`);
    const second = Array.from({ length: 8 }, (_v, i) => `two-${String(i)}`);
    const ports = {
      ...scripted(["SEARCH: one", "SEARCH: two", "Answer [1]."], { one: first, two: second }),
      windowSize: 16,
    };

    const settled = await answerWithFollowUpSearch(ports, initialInput(SIXTEEN));

    // Four of each earlier search remain: its best, in the order they were shown.
    expect(chunksOf(settled.answerInput)).toEqual([
      ...second,
      ...first.slice(0, 4),
      ...SIXTEEN.slice(0, 4),
    ]);
  });

  it("keeps the earlier search's passage where an uneven cut meets two equal places", async () => {
    const ports = {
      ...scripted(["SEARCH: one", "SEARCH: two", "Answer [1]."], {
        one: ["one-0", "one-1"],
        two: ["two-0"],
      }),
      windowSize: 4,
    };

    const settled = await answerWithFollowUpSearch(ports, initialInput(["a", "b", "c", "d"]));

    // After the first search: one-0, one-1, a, b. One of the two second places has to go.
    expect(chunksOf(settled.answerInput)).toEqual(["two-0", "one-0", "a", "b"]);
  });

  it("answers from the passages it has when the new ones cannot be ordered", async () => {
    const ports: ScriptedPorts = {
      ...scripted(["SEARCH: term", "From what I have [1]."], { term: ["new"] }),
      rerank: () => Promise.reject(new Error("reranker unavailable")),
    };
    const settled = await answerWithFollowUpSearch(ports, initialInput(["a"]));
    expect(chunksOf(settled.answerInput)).toEqual(["a"]);
    expect(settled.summary.outcome).toBe("search-failed");
  });

  it("offers a search without passages and names no citations then", async () => {
    const ports = scripted(["SEARCH: words", "Nothing in the documents."], {}, 1);

    const settled = await answerWithFollowUpSearch(ports, initialInput([]));

    expect(ports.searched).toEqual(["words"]);
    expect(ports.generated.map((input) => input.followUpSearchInstruction)).toEqual([
      followUpSearchInstruction(1, false),
      FOLLOW_UP_SEARCH_SPENT_UNCITED_INSTRUCTION,
    ]);
    for (const input of ports.generated) {
      expect(input.followUpSearchInstruction).not.toContain("citations above");
    }
    expect(settled.summary.outcome).toBe("stopped-no-new-evidence");
  });

  it("answers at once when the model does not ask, and offers the search in that request", async () => {
    const ports = scripted(["The period is three months [1]."], {});
    const settled = await answerWithFollowUpSearch(ports, initialInput(["a"]));
    expect(settled.text).toBe("The period is three months [1].");
    expect(settled.summary).toEqual({
      searchCount: 0,
      addedReferenceCount: 0,
      outcome: "not-used",
    });
    expect(ports.generated[0]?.followUpSearchInstruction).toBe(followUpSearchInstruction(2));
    expect(settled.answerInput.followUpSearchInstruction).toBeUndefined();
    expect(ports.searched).toEqual([]);
  });

  it("searches with the model's words and answers from the merged passages", async () => {
    const ports = scripted(["SEARCH: termination", "It is three months [1]."], {
      termination: ["b"],
    });
    const settled = await answerWithFollowUpSearch(ports, initialInput(["a"]));
    expect(ports.searched).toEqual(["termination"]);
    expect(chunksOf(ports.generated[1])).toEqual(["b", "a"]);
    expect(ports.generated[1]?.pack.citations.map((entry) => entry.chunkId)).toEqual(["b", "a"]);
    expect(settled.text).toBe("It is three months [1].");
    expect(chunksOf(settled.answerInput)).toEqual(["b", "a"]);
    expect(settled.summary).toEqual({
      searchCount: 1,
      addedReferenceCount: 1,
      outcome: "answered-after-search",
    });
  });

  it("asks for the answer without the offer once the searches are spent", async () => {
    const ports = scripted(["SEARCH: one", "SEARCH: two", "Final [1]."], {
      one: ["b"],
      two: ["c"],
    });
    const settled = await answerWithFollowUpSearch(ports, initialInput(["a"]));
    expect(ports.searched).toEqual(["one", "two"]);
    expect(ports.generated).toHaveLength(3);
    expect(ports.generated[1]?.followUpSearchInstruction).toBe(followUpSearchInstruction(1));
    expect(ports.generated[2]?.followUpSearchInstruction).toBe(FOLLOW_UP_SEARCH_SPENT_INSTRUCTION);
    expect(settled.answerInput.followUpSearchInstruction).toBeUndefined();
    expect(chunksOf(settled.answerInput)).toEqual(["c", "b", "a"]);
    expect(settled.summary).toEqual({
      searchCount: 2,
      addedReferenceCount: 2,
      outcome: "answered-after-search",
    });
  });

  it("lets a passage the prompt fitting left out come forward once a search finds it", async () => {
    const ports = scripted(["SEARCH: deadline", "It ends in May [1]."], { deadline: ["b"] });
    const settled = await answerWithFollowUpSearch(
      { ...ports, promptReferences: () => [reference("a")] },
      initialInput(["a", "b"]),
    );
    expect(ports.generated).toHaveLength(2);
    expect(chunksOf(ports.generated[1])).toEqual(["b", "a"]);
    expect(settled.summary).toEqual({
      searchCount: 1,
      addedReferenceCount: 1,
      outcome: "answered-after-search",
    });
  });

  it("stops searching when a search finds no new passage", async () => {
    const ports = scripted(["SEARCH: nothing", "Not in the documents."], { nothing: ["a"] });
    const settled = await answerWithFollowUpSearch(ports, initialInput(["a"]));
    expect(ports.generated).toHaveLength(2);
    expect(ports.generated[1]?.followUpSearchInstruction).toBe(FOLLOW_UP_SEARCH_SPENT_INSTRUCTION);
    expect(chunksOf(settled.answerInput)).toEqual(["a"]);
    // The search was dispatched, so it counts although it found nothing new.
    expect(settled.summary).toEqual({
      searchCount: 1,
      addedReferenceCount: 0,
      outcome: "stopped-no-new-evidence",
    });
  });

  it("does not count a passage as new when an earlier search pushed it out of the window", async () => {
    const initial = Array.from({ length: DEFAULT_RETRIEVAL_TOP_K }, (_v, i) => `old-${String(i)}`);
    const fresh = Array.from({ length: DEFAULT_RETRIEVAL_TOP_K }, (_v, i) => `new-${String(i)}`);
    const pushedOut = initial.slice(
      DEFAULT_RETRIEVAL_TOP_K - Math.ceil(DEFAULT_RETRIEVAL_TOP_K / 2),
    );
    const ports = scripted(["SEARCH: first", "SEARCH: second", "Answer [1]."], {
      first: fresh,
      second: pushedOut,
    });
    const settled = await answerWithFollowUpSearch(ports, initialInput(initial));
    expect(ports.searched).toEqual(["first", "second"]);
    expect(settled.summary).toEqual({
      searchCount: 2,
      addedReferenceCount: Math.ceil(DEFAULT_RETRIEVAL_TOP_K / 2),
      outcome: "stopped-no-new-evidence",
    });
  });

  it.each([
    ["an empty", "SEARCH:"],
    ["a too short", "SEARCH: a"],
    ["a too long", `SEARCH: ${"x".repeat(FOLLOW_UP_SEARCH_QUERY_MAX_CHARS + 1)}`],
  ])("never searches with %s request and never shows it as the answer", async (_label, request) => {
    const ports = scripted([request, "From what I have [1]."], {});
    const settled = await answerWithFollowUpSearch(ports, initialInput(["a"]));
    expect(ports.searched).toEqual([]);
    expect(ports.generated[1]?.followUpSearchInstruction).toBe(FOLLOW_UP_SEARCH_SPENT_INSTRUCTION);
    expect(settled.text).toBe("From what I have [1].");
    expect(settled.summary).toEqual({
      searchCount: 0,
      addedReferenceCount: 0,
      outcome: "search-rejected",
    });

    const again = scripted([request, request], {});
    const settledAgain = await answerWithFollowUpSearch(again, initialInput(["a"]));
    expect(settledAgain.text).not.toContain("SEARCH");
    expect(isNoEvidenceAnswerText(settledAgain.text)).toBe(true);
    expect(settledAgain.summary.outcome).toBe("unanswered");
  });

  it("does not run a search that repeats the question or an earlier search", async () => {
    const ports = scripted(["SEARCH: what is the  NOTICE period?", "Answer."], {});
    const settled = await answerWithFollowUpSearch(ports, initialInput(["a"]));
    expect(ports.searched).toEqual([]);
    expect(settled.summary.outcome).toBe("stopped-no-new-evidence");

    const repeated = scripted(["SEARCH: term", "SEARCH: Term", "Answer [1]."], { term: ["b"] });
    const settledRepeat = await answerWithFollowUpSearch(repeated, initialInput(["a"]));
    expect(repeated.searched).toEqual(["term"]);
    expect(settledRepeat.summary).toEqual({
      searchCount: 1,
      addedReferenceCount: 1,
      outcome: "stopped-no-new-evidence",
    });
  });

  it("never searches after a cancellation and never returns the request as the answer", async () => {
    const ports: ScriptedPorts = {
      ...scripted(["SEARCH: term"], { term: ["b"] }),
      aborted: () => true,
    };
    const settled = await answerWithFollowUpSearch(ports, initialInput(["a"]));
    expect(ports.searched).toEqual([]);
    expect(ports.generated).toHaveLength(1);
    expect(settled.text).not.toContain("SEARCH");
    expect(settled.summary.outcome).toBe("unanswered");
  });

  it("replaces a search request after the offer was withdrawn with Keiko's not-found notice", async () => {
    const ports = scripted(["SEARCH: one", "SEARCH: again"], { one: ["b"] }, 1);
    const settled = await answerWithFollowUpSearch(ports, initialInput(["a"]));
    expect(ports.generated).toHaveLength(2);
    expect(settled.text).not.toContain("SEARCH");
    expect(isNoEvidenceAnswerText(settled.text)).toBe(true);
    expect(settled.summary).toEqual({
      searchCount: 1,
      addedReferenceCount: 1,
      outcome: "unanswered",
    });
  });

  it("reports a follow-up only during a fresh search and its ranking", async () => {
    const phases: string[] = [];
    const ports = scripted(["SEARCH: term", "SEARCH: term", "Answer [1]."], { term: ["b"] });
    await answerWithFollowUpSearch(
      {
        ...ports,
        onSearch: (active) => phases.push(active ? "start" : "end"),
        search: (text) => {
          phases.push("search");
          return ports.search(text);
        },
        rerank: (_text, passages) => {
          phases.push("rank");
          return Promise.resolve(passages);
        },
      },
      initialInput(["a"]),
    );
    expect(phases).toEqual(["start", "search", "rank", "end"]);
  });

  it("answers from the passages it has when a follow-up search fails", async () => {
    const searching: boolean[] = [];
    const ports: ScriptedPorts = {
      ...scripted(["SEARCH: term", "From what I have [1]."], {}),
      onSearch: (active) => searching.push(active),
      search: () => Promise.reject(new Error("embedding endpoint unavailable")),
    };
    const settled = await answerWithFollowUpSearch(ports, initialInput(["a"]));
    expect(searching).toEqual([true, false]);
    expect(settled.text).toBe("From what I have [1].");
    expect(ports.generated[1]?.followUpSearchInstruction).toBe(FOLLOW_UP_SEARCH_SPENT_INSTRUCTION);
    expect(settled.summary).toEqual({
      searchCount: 1,
      addedReferenceCount: 0,
      outcome: "search-failed",
    });
  });

  it("lets a cancellation during a follow-up search end the turn", async () => {
    let aborted = false;
    const ports: ScriptedPorts = {
      ...scripted(["SEARCH: term"], {}),
      search: () => {
        aborted = true;
        return Promise.reject(new Error("aborted"));
      },
      aborted: () => aborted,
    };
    await expect(answerWithFollowUpSearch(ports, initialInput(["a"]))).rejects.toThrow("aborted");
  });

  it("treats the same words with other punctuation as a repeat", async () => {
    const ports = scripted(["SEARCH: Notice-period?", "Answer."], {});
    const settled = await answerWithFollowUpSearch(ports, {
      ...initialInput(["a"]),
      query: { conversationId: "c", text: "notice period" },
    });
    expect(ports.searched).toEqual([]);
    expect(settled.summary.outcome).toBe("stopped-no-new-evidence");
  });

  it("offers nothing when no search is allowed", async () => {
    const ports = scripted(["Answer [1]."], {}, 0);
    const settled = await answerWithFollowUpSearch(ports, initialInput(["a"]));
    expect(ports.generated[0]?.followUpSearchInstruction).toBeUndefined();
    expect(settled.summary.outcome).toBe("not-used");
  });
});
