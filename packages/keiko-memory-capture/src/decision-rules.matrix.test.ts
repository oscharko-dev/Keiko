import { describe, expect, it } from "vitest";

import {
  type MemoryId,
  type MemoryProposalId,
  type ProjectId,
  type UserId,
} from "@oscharko-dev/keiko-contracts/memory";

import { extractSalientMemories } from "./salience.js";
import type {
  CaptureContext,
  SalienceDeps,
  SalienceDiagnostic,
  SalienceInput,
  SalienceOutcome,
} from "./types.js";

const FIXED_NOW = Date.UTC(2026, 10, 5);

function baseContext(overrides: Partial<CaptureContext> = {}): CaptureContext {
  return {
    userId: "u-1" as UserId,
    projectId: "p-1" as ProjectId,
    nowMs: 0,
    newMemoryId: (): MemoryId => "ignored" as MemoryId,
    newProposalId: (): MemoryProposalId => "ignored" as MemoryProposalId,
    ...overrides,
  };
}

interface Harness {
  readonly deps: SalienceDeps;
  readonly diagnostics: SalienceDiagnostic[];
  readonly calls: (readonly { readonly role: string; readonly content: string }[])[];
}

function harness(reply: string): Harness {
  const diagnostics: SalienceDiagnostic[] = [];
  const calls: Harness["calls"] = [];
  let next = 0;
  return {
    diagnostics,
    calls,
    deps: {
      callModel: () => Promise.resolve(reply),
      callModelMessages: (messages): Promise<string> => {
        calls.push(messages);
        return Promise.resolve(reply);
      },
      now: () => FIXED_NOW,
      newMemoryId: () => `m-${String(next++)}` as MemoryId,
      newProposalId: () => `pr-${String(next++)}` as MemoryProposalId,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    },
  };
}

function reply(...items: readonly object[]): string {
  return JSON.stringify({ items });
}

function fact(body: string, evidence: string, overrides: object = {}): object {
  return {
    body,
    evidence,
    about: "self",
    type: "preference",
    relation: "new",
    related: null,
    ...overrides,
  };
}

function input(userText: string, overrides: Partial<SalienceInput> = {}): SalienceInput {
  return { userText, knownFacts: [], context: baseContext(), ...overrides };
}

type Candidate = Extract<SalienceOutcome, { readonly kind: "candidate" }>;

function candidates(outcomes: readonly SalienceOutcome[]): readonly Candidate[] {
  return outcomes.filter((outcome): outcome is Candidate => outcome.kind === "candidate");
}

async function learn(
  userText: string,
  items: readonly object[],
  overrides: Partial<SalienceInput> = {},
): Promise<readonly SalienceOutcome[]> {
  return extractSalientMemories(input(userText, overrides), harness(reply(...items)).deps);
}

// Every path that may learn a decision: the deterministic fallback, the model quoting the claim as a
// decision, and the model labelling it a plain fact.
async function decisionsFromEveryPath(text: string): Promise<readonly (readonly string[])[]> {
  const claim = text.slice(0, -1);
  return Promise.all([
    learn(text, []),
    learn(text, [fact(claim, claim, { type: "decision" })]),
    learn(text, [fact(claim, claim, { type: "fact" })]),
  ]).then((runs) =>
    runs.map((outcomes) =>
      candidates(outcomes)
        .filter((outcome) => outcome.proposal.type === "decision")
        .map((outcome) => outcome.proposal.body),
    ),
  );
}

const NONE: Record<string, readonly string[]> = {
  negation: [
    "I did not choose cork.",
    "I never chose cork.",
    "I didn't pick cork for the walls.",
    "Ich habe mich nicht für Kork entschieden.",
    "Ich habe Kork nicht gewählt.",
    "Ich habe mich nie für Kork entschieden.",
    "Ehrlich gesagt, ich habe Kork nicht gewählt.",
    "Ich habe keinen Kork gewählt.",
    "I did not really choose cork.",
    "I have never chosen cork for the walls.",
    "Ich habe mich für das nicht entschieden.",
    "Ich habe mich für Kork nicht entschieden.",
  ],
  modal: [
    "I would choose cork.",
    "I might choose cork for the walls.",
    "I could pick cork.",
    "Ich würde Kork wählen.",
    "Ich könnte mich für Kork entscheiden.",
    "Ich hätte Kork gewählt.",
  ],
  hypothesis: [
    "If it is cheap, I choose cork.",
    "In case the budget allows it, I pick cork.",
    "Falls es günstig ist, wähle ich Kork.",
    "Wenn das Budget reicht, entscheide ich mich für Kork.",
  ],
  quotation: [
    'My colleague said: "I chose cork."',
    "He chose cork for the walls.",
    "Mein Kollege hat sich für Kork entschieden.",
    "Sie sagte: „Ich wähle Kork.“",
  ],
  question: [
    "Should I choose cork?",
    "Did I choose cork?",
    "Soll ich Kork wählen?",
    "Habe ich mich für Kork entschieden?",
  ],
  "one occasion": [
    "I chose cork, but only for this week.",
    "I chose cork - only for this week.",
    "I chose cork just for today.",
    "Ich habe mich für Kork entschieden, aber nur für diese Woche.",
    "Ich habe mich für Kork entschieden – nur für diesen Monat.",
    "Ich wähle Kork nur für heute.",
  ],
  "near miss": [
    "I almost chose cork.",
    "I, almost, chose cork.",
    "Ich habe mich, ehrlich gesagt, fast für Kork entschieden.",
    "Fast habe ich, nach langem Nachdenken, Kork gewählt.",
  ],
};

const SOME: Record<string, readonly string[]> = {
  // Deciding against an option is a decision of its own.
  refusal: ["I decided against cork.", "Ich habe mich gegen Kork entschieden."],
  "negation inside the choice": [
    "I chose not to use Redis.",
    "Ich habe beschlossen, Redis nicht zu nutzen.",
    "I chose cork, not felt.",
    "Ich habe mich für Kork, nicht für Filz entschieden.",
    "Ich habe mich nicht für Kork, sondern für Filz entschieden.",
    "Ich habe Kork, nicht Filz gewählt.",
  ],
  // A negation that belongs to another verb or to the chosen thing denies no choice.
  "negation elsewhere": [
    "I never hesitated to choose cork.",
    "Ich habe mich für die nicht brennbaren Möbel entschieden.",
    "Ich habe mich für nicht brennbare Möbel entschieden.",
  ],
  plain: ["I chose cork for the walls.", "Ich habe mich für Kork entschieden."],
  aside: [
    "I chose, to be honest, cork for the walls.",
    "Ich habe mich, ehrlich gesagt, für Kork entschieden.",
    "Ich habe Kork (den hellen) für die Wände gewählt.",
  ],
  "lasting limit": [
    "I chose cork for this room.",
    "Ich habe mich für Kork in diesem Raum entschieden.",
  ],
  "near-miss modifier": [
    "Ich habe mich für die fast neuen Möbel entschieden.",
    "I chose the almost new desk.",
  ],
};

describe("decision rule matrix (#4684)", () => {
  it.each(Object.entries(NONE).flatMap(([cell, texts]) => texts.map((text) => [cell, text])))(
    "%s: learns no decision from %j on any path",
    async (_cell, text) => {
      expect(await decisionsFromEveryPath(text)).toEqual([[], [], []]);
    },
  );

  it.each(Object.entries(SOME).flatMap(([cell, texts]) => texts.map((text) => [cell, text])))(
    "%s: learns the decision of %j from the model's quote",
    async (_cell, text) => {
      const [, quoted] = await decisionsFromEveryPath(text);
      expect(quoted?.length).toBe(1);
    },
  );

  it.each([
    "Ich habe mich für die nicht brennbaren Möbel entschieden.",
    "Ich habe mich für nicht brennbare Möbel entschieden.",
  ])("learns the decision of %j on every path", async (text) => {
    const runs = await decisionsFromEveryPath(text);
    expect(runs.map((bodies) => bodies.length)).toEqual([1, 1, 1]);
  });
});
