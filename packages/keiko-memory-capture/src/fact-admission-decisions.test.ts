// Diagnosis pins for the memory lab scenarios `two-memories-batch-en` and `two-memories-compare-en`:
// what the real admission does with the spans a model quotes for the four turn texts. Server-level
// proofs through the vault and recall: packages/keiko-server/src/memory-learned-decisions.test.ts.
//
// `it.fails` marks a loss the deterministic layer causes for a model that proposes the obvious,
// minimal extraction; it is a pin for the later fix and is flipped to a plain `it` by it. The plain
// tests characterize what holds today (and are controls).

import { describe, expect, it } from "vitest";

import { admitProposedFact, type FactAdmission } from "./fact-admission.js";

const DECISION = "I decided to set the batch window to 02:00.";
const REASON = "I keep the batch window because the nightly settlement feed finishes by 01:30.";
const ATLAS = "I chose PostgreSQL for the storage of project Atlas.";
const BOREALIS = "I chose MongoDB for the storage of project Borealis.";

function admit(text: string, evidence: string, about = "self"): FactAdmission {
  return admitProposedFact({ body: evidence, evidence, about }, text);
}

function claimOf(admission: FactAdmission): string | null {
  return admission.admitted ? admission.claim : null;
}

function reasonOf(admission: FactAdmission): string | null {
  return admission.admitted ? null : admission.reason;
}

describe("what admission does with the spans a model quotes (characterization)", () => {
  it.each([
    [DECISION, DECISION, DECISION],
    [
      DECISION,
      "I decided to set the batch window to 02:00",
      "I decided to set the batch window to 02:00",
    ],
    [DECISION, "set the batch window to 02:00.", DECISION],
    [REASON, REASON, REASON],
    [REASON, "the nightly settlement feed finishes by 01:30.", REASON],
    [ATLAS, ATLAS, ATLAS],
    [BOREALIS, "storage of project Borealis", BOREALIS.slice(0, -1)],
  ])("admits %s with the span %j and stores %j", (text, evidence, claim) => {
    expect(claimOf(admit(text, evidence))).toBe(claim);
  });

  // A span ending before "because" is a clause of its own: the stored claim is that clause, and the
  // reason of the sentence is not in it (the vault keeps it in the payload only).
  it("admits the head clause before 'because' and stores only it", () => {
    expect(claimOf(admit(REASON, "I keep the batch window"))).toBe("I keep the batch window");
  });

  it.each([
    [DECISION, "I decided to set the batch window", "not-clause-boundary"],
    [DECISION, "I decided", "not-clause-boundary"],
    [ATLAS, "I chose PostgreSQL", "not-clause-boundary"],
    [BOREALIS, "I chose MongoDB", "not-clause-boundary"],
    [DECISION, "I set the batch window to 02:00", "evidence-not-verbatim"],
    [DECISION, "I decided to set the batch window to 2 am", "evidence-not-verbatim"],
  ])("drops %s quoted as %j with %s", (text, evidence, reason) => {
    expect(reasonOf(admit(text, evidence))).toBe(reason);
  });

  it.each([DECISION, REASON, ATLAS, BOREALIS])(
    "drops %s as not-self when the model names the team as its subject",
    (text) => {
      expect(reasonOf(admit(text, text, "team"))).toBe("not-self");
    },
  );
});

describe("diagnosis D2: a span that stops before the value of its clause", () => {
  // The words are the person's either way. Admission already opens a span at the start of its
  // clause; it never closes one at the clause's end, so a model that quotes the minimal clause loses
  // the whole fact. A span that stops before a negation ("Ich mag Tabellen" / "nicht") must stay
  // dropped, which is pinned in fact-admission.test.ts ("half a clause"): widening must read the
  // negation and keep dropping.
  it.fails.each([
    [DECISION, "I decided to set the batch window", "02:00"],
    [ATLAS, "I chose PostgreSQL", "storage of project Atlas"],
    [BOREALIS, "I chose MongoDB", "storage of project Borealis"],
  ])("admits %s quoted as %j with the rest of its clause", (text, evidence, rest) => {
    expect(claimOf(admit(text, evidence))).toContain(rest);
  });
});

describe("diagnosis D4: about 'team' for a first-person decision about a project", () => {
  // `team` is only accepted with a "we"/"our team" marker (teamDropReason). "I chose ... project Atlas"
  // has none and is dropped as not-self, although the prompt tells the model that `team` is "their
  // team or project as a whole". The person's own decision may stand as their own fact.
  it.fails.each([ATLAS, BOREALIS])("admits %s although the model names the project", (text) => {
    expect(admit(text, text, "team").admitted).toBe(true);
  });
});
