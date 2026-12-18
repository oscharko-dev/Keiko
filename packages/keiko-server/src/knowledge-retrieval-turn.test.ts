// Follow-up search passages are citable under the number the model saw (PR #4831 review).

import { describe, expect, it } from "vitest";

import type { RetrievalReference } from "@oscharko-dev/keiko-contracts";

import {
  citableReferencesFor,
  citationNumberFor,
  createKnowledgeRetrievalTurn,
  followUpCitations,
  knowledgeCitationReadout,
} from "./knowledge-retrieval-turn.js";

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
    turn.delivered.add(name);
  }
  return readout;
}

describe("citableReferencesFor", () => {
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
    turn.delivered.add("s2");
    const citable = citableReferencesFor([reference("p1")], readout);
    expect(citable[1]).toBeUndefined();
    expect(citable[2]?.chunkId).toBe("s2");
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
  it("names every follow-up passage under its own marker and nothing for the prompt's", () => {
    const sent = [reference("p1"), reference("p2")];
    const citable = citableReferencesFor(sent, openedTurn(4, ["s1", "s2"]));
    expect(
      followUpCitations(sent.length, citable).map((entry) => [
        entry.marker,
        entry.reference.chunkId,
      ]),
    ).toEqual([
      [5, "s1"],
      [6, "s2"],
    ]);
  });

  it("is empty when no follow-up passage reached the model", () => {
    const sent = [reference("p1")];
    expect(followUpCitations(sent.length, citableReferencesFor(sent, undefined))).toEqual([]);
  });
});
