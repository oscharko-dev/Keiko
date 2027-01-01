// Follow-up search passages are citable under the number the model saw (PR #4831 review).

import { describe, expect, it } from "vitest";

import type { KnowledgeCapsuleId, RetrievalReference } from "@oscharko-dev/keiko-contracts";

import {
  citableReferencesFor,
  citationNumberFor,
  createKnowledgeRetrievalTurn,
  deliveredCitationEvidence,
  shortenedKnowledgeCapsules,
  followUpCitations,
  knowledgeCitationReadout,
} from "./knowledge-retrieval-turn.js";
import { recordDeliveredPassages } from "./knowledge-retrieve-view.js";

function reference(name: string): RetrievalReference {
  return { chunkId: name } as unknown as RetrievalReference;
}

function openedTurn(
  base: number,
  passages: readonly string[],
): ReturnType<typeof knowledgeCitationReadout> {
  const turn = createKnowledgeRetrievalTurn();
  const readout = knowledgeCitationReadout(turn);
  readout.open(base);
  for (const name of passages) {
    citationNumberFor(turn, { passageId: name, reference: reference(name) });
    turn.delivered.set(name, { text: `text of ${name}`, shortened: false });
  }
  return readout;
}

describe("citableReferencesFor", () => {
  it("reuses a prompt number across searches and leaves withheld positions vacant", () => {
    const turn = createKnowledgeRetrievalTurn();
    const readout = knowledgeCitationReadout(turn);
    const pod = "pod-original" as KnowledgeCapsuleId;
    const second = { ...reference("p2"), capsuleId: pod };
    const prompt = [{ ...reference("p1"), capsuleId: pod }, second];
    readout.open(4, prompt);
    readout.open(1, [second]);
    const repeat = { ...second, score: 0.3 };
    const repeated = { passageId: "p2", reference: repeat };
    expect(citationNumberFor(turn, repeated)).toBe(2);
    expect(citationNumberFor(turn, repeated)).toBe(2);
    const other = { ...repeat, capsuleId: "pod-other" as KnowledgeCapsuleId };
    expect(citationNumberFor(turn, { passageId: "other", reference: other })).toBe(5);
    recordDeliveredPassages(turn, [
      { passageId: "p2", text: "same" },
      { passageId: "other", text: "other" },
    ]);

    const citations = citableReferencesFor(prompt, readout);
    expect(citations[1]).toBe(prompt[1]);
    expect(citations[2]).toBeUndefined();
    expect(citations[3]).toBeUndefined();
    expect(citations[4]).toEqual(other);
    expect(followUpCitations(prompt.length, readout).map((entry) => entry.marker)).toEqual([5]);
  });

  it("keeps a longer tool copy under the prompt marker even when a later fit omits it", () => {
    const turn = createKnowledgeRetrievalTurn();
    const readout = knowledgeCitationReadout(turn);
    const sent = [reference("a"), reference("b")];
    readout.open(3, sent);
    expect(citationNumberFor(turn, { passageId: "b", reference: reference("b") })).toBe(2);
    expect(citableReferencesFor([], readout)).toEqual([]);
    const head = "b".repeat(899);
    const text = head + " after the cut: 1207";
    recordDeliveredPassages(turn, [{ passageId: "b", text }]);
    expect(citableReferencesFor([], readout)[1]).toEqual(sent[1]);
    expect(followUpCitations(1, readout)).toMatchObject([{ marker: 2, excerpt: text }]);

    const evidence = [
      { marker: 1, text: "first", shortened: false },
      { marker: 2, text: head + "…", shortened: true },
    ];
    const merged = deliveredCitationEvidence(evidence, sent, readout, (item) => ({
      marker: item.marker,
      text: item.excerpt,
      shortened: item.shortened === true,
    }));
    expect(merged).toEqual([evidence[0], { marker: 2, text, shortened: false }]);
  });

  it("keeps a complete original and rejects a different prompt at the same marker", () => {
    const turn = createKnowledgeRetrievalTurn();
    const readout = knowledgeCitationReadout(turn);
    const prompt = reference("a");
    readout.open(1, [prompt]);
    citationNumberFor(turn, { passageId: "a", reference: prompt });
    recordDeliveredPassages(turn, [{ passageId: "a", text: "longer but unrelated" }]);
    const current = [{ marker: 1, text: "short…", shortened: true }];
    const complete = [{ marker: 1, text: "longer…", shortened: false }];
    const render = (): (typeof current)[number] => ({
      marker: 1,
      text: "longer but unrelated",
      shortened: false,
    });
    expect(deliveredCitationEvidence(current, [prompt], readout, render)).toEqual(current);
    expect(deliveredCitationEvidence(complete, [prompt], readout, render)).toEqual(complete);
    expect(deliveredCitationEvidence([], [reference("b")], readout, render)).toEqual([]);
  });

  it("attributes a shortened repeat to its pod after a two-to-one refit", () => {
    const turn = createKnowledgeRetrievalTurn();
    const readout = knowledgeCitationReadout(turn);
    const first = reference("a");
    const referenceB = { ...reference("b"), capsuleId: "pod-b" as KnowledgeCapsuleId };
    readout.open(2, [first, referenceB]);
    const repeated = { passageId: "b", reference: referenceB };
    expect(citationNumberFor(turn, repeated)).toBe(2);
    readout.open(1, [first]);
    expect(shortenedKnowledgeCapsules([], readout)).toEqual(new Set());
    recordDeliveredPassages(turn, [{ passageId: "b", text: "partial…", shortened: true }]);
    expect(citableReferencesFor([first], readout)[1]).toBe(referenceB);
    expect(shortenedKnowledgeCapsules([], readout)).toEqual(new Set([referenceB.capsuleId]));
    recordDeliveredPassages(turn, [{ passageId: "b", text: "partial plus the rest" }]);
    expect(shortenedKnowledgeCapsules([], readout)).toEqual(new Set());
  });

  it("numbers passages after the base and leaves the numbers between unattached", () => {
    const sent = [reference("p1"), reference("p2")];
    const citable = citableReferencesFor(sent, openedTurn(4, ["s1", "s2"]));
    expect(citable[0]).toBe(sent[0]);
    expect(citable[1]).toBe(sent[1]);
    expect(citable[2]).toBeUndefined();
    expect(citable[3]).toBeUndefined();
    expect(citable[4]?.chunkId).toBe("s1");
    expect(citable[5]?.chunkId).toBe("s2");
  });

  it("keeps the passage numbers when a repair prompt carries fewer references", () => {
    const citable = citableReferencesFor([reference("p1")], openedTurn(3, ["s1"]));
    expect(citable[1]).toBeUndefined();
    expect(citable[2]).toBeUndefined();
    expect(citable[3]?.chunkId).toBe("s1");
  });

  // Audit of #4831: a number reserved for a result that never reached the model named its passage.
  it("attaches no passage under a number whose result never reached the model", () => {
    const turn = createKnowledgeRetrievalTurn();
    const readout = knowledgeCitationReadout(turn);
    readout.open(1);
    citationNumberFor(turn, { passageId: "s1", reference: reference("s1") });
    citationNumberFor(turn, { passageId: "s2", reference: reference("s2") });
    turn.delivered.set("s2", { text: "text of s2", shortened: false });
    const citable = citableReferencesFor([reference("p1")], readout);
    expect(citable[1]).toBeUndefined();
    expect(citable[2]?.chunkId).toBe("s2");
  });

  it("keeps both citation views aligned across a withheld middle passage", () => {
    const turn = createKnowledgeRetrievalTurn();
    const readout = knowledgeCitationReadout(turn);
    const sent = [reference("prompt")];
    readout.open(sent.length, sent);
    for (const passageId of ["first", "withheld", "last"]) {
      citationNumberFor(turn, { passageId, reference: reference(passageId) });
    }
    recordDeliveredPassages(turn, [
      { passageId: "first", text: "first excerpt" },
      { passageId: "last", text: "last excerpt" },
    ]);

    const references = citableReferencesFor(sent, readout);
    const citations = followUpCitations(sent.length, readout);
    expect(citations).toMatchObject([
      { marker: 2, reference: reference("first") },
      { marker: 4, reference: reference("last") },
    ]);
    expect(references[2]).toBeUndefined();
    for (const citation of citations) {
      expect(references[citation.marker - 1]).toEqual(citation.reference);
    }
  });

  it("attaches no passage when a prompt numbered past the passages' base", () => {
    const sent = [reference("p1"), reference("p2"), reference("p3")];
    expect(citableReferencesFor(sent, openedTurn(2, ["s1"]))).toBe(sent);
  });

  it("is the prompt's references alone without a turn, a base or a passage", () => {
    const sent = [reference("p1")];
    expect(citableReferencesFor(sent, undefined)).toBe(sent);
    expect(citableReferencesFor(sent, openedTurn(1, []))).toBe(sent);
    const unopened = knowledgeCitationReadout(createKnowledgeRetrievalTurn());
    expect(citableReferencesFor(sent, unopened)).toBe(sent);
  });

  it("keeps the first base and one number per passage", () => {
    const turn = createKnowledgeRetrievalTurn();
    const readout = knowledgeCitationReadout(turn);
    expect(
      citationNumberFor(turn, { passageId: "s0", reference: reference("s0") }),
    ).toBeUndefined();
    readout.open(2);
    readout.open(7);
    expect(readout.base()).toBe(2);
    expect(citationNumberFor(turn, { passageId: "s1", reference: reference("s1") })).toBe(3);
    expect(citationNumberFor(turn, { passageId: "s2", reference: reference("s2") })).toBe(4);
    expect(citationNumberFor(turn, { passageId: "s1", reference: reference("s1") })).toBe(3);
  });
});

// CodeRabbit on #4831: a numeric claim citing a follow-up passage had no evidence for the
// entailment stage, so it passed unjudged.
describe("followUpCitations", () => {
  it("names every follow-up passage under its own marker with the excerpt the model received", () => {
    const sent = [reference("p1"), reference("p2")];
    expect(
      followUpCitations(sent.length, openedTurn(4, ["s1", "s2"])).map((entry) => [
        entry.marker,
        entry.reference.chunkId,
        entry.excerpt,
      ]),
    ).toEqual([
      [5, "s1", "text of s1"],
      [6, "s2", "text of s2"],
    ]);
  });

  it("is empty when no follow-up passage reached the model or the prompt numbered past them", () => {
    expect(followUpCitations(1, undefined)).toEqual([]);
    expect(followUpCitations(3, openedTurn(2, ["s1"]))).toEqual([]);
  });
});

// CodeRabbit on #4831: a passage was marked delivered although only a withheld copy reached the
// model, so its number, reserved by an earlier unsent result, named it.
describe("recordDeliveredPassages", () => {
  it("delivers only a passage whose text reached the model, keeping its first excerpt", () => {
    const turn = createKnowledgeRetrievalTurn();
    recordDeliveredPassages(turn, [
      { passageId: "withheld", sourceUnavailable: true },
      { passageId: "s1", text: "first" },
    ]);
    recordDeliveredPassages(turn, [{ passageId: "s1", text: "second" }]);
    expect([...turn.delivered]).toEqual([["s1", { text: "first", shortened: false }]]);
  });

  it("takes the longer text of a passage that was delivered cut before", () => {
    const turn = createKnowledgeRetrievalTurn();
    recordDeliveredPassages(turn, [{ passageId: "s1", text: "Der Code…", shortened: true }]);
    recordDeliveredPassages(turn, [{ passageId: "s1", text: "Der Code lautet 7." }]);
    recordDeliveredPassages(turn, [{ passageId: "s1", text: "Der…", shortened: true }]);
    expect([...turn.delivered]).toEqual([["s1", { text: "Der Code lautet 7.", shortened: false }]]);
  });
});

it("uses a complete copy that restores the last character of a delivered passage", () => {
  const turn = createKnowledgeRetrievalTurn();
  const readout = knowledgeCitationReadout(turn);
  readout.open(1);
  citationNumberFor(turn, { passageId: "s1", reference: reference("s1") });
  recordDeliveredPassages(turn, [{ passageId: "s1", text: "abcd…", shortened: true }]);
  expect(readout.shortened?.()).toBe(true);
  recordDeliveredPassages(turn, [{ passageId: "s1", text: "abcde" }]);
  expect(readout.passages()[0]?.excerpt).toBe("abcde");
  expect(readout.shortened?.()).toBe(false);
});

it("keeps the first complete source when its own final character is an ellipsis", () => {
  const turn = createKnowledgeRetrievalTurn();
  const readout = knowledgeCitationReadout(turn);
  readout.open(1);
  citationNumberFor(turn, { passageId: "s1", reference: reference("s1") });
  recordDeliveredPassages(turn, [{ passageId: "s1", text: "abcd…" }]);
  recordDeliveredPassages(turn, [{ passageId: "s1", text: "abcdef…", shortened: true }]);
  expect(readout.passages()[0]?.excerpt).toBe("abcd…");
  expect(readout.shortened?.()).toBe(false);
});
