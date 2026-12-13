import { describe, expect, it } from "vitest";

import {
  type MemoryId,
  type MemoryProposalId,
  type ProjectId,
  type UserId,
} from "@oscharko-dev/keiko-contracts/memory";

import type { KnownFact } from "./fact-relation.js";
import { decisionStatedBefore, restatesDecision } from "./reason-follow-up.js";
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
    "I have not, as yet, chosen cork.",
    "I never explicitly chose cork for the walls.",
    "Ich habe mich für das nicht wirklich entschieden.",
    "Ich habe mich für das nicht wieder endgültig entschieden.",
    "Ich habe mich für das nicht wirklich endgültig entschieden.",
    "Ich habe mich für das nicht vollkommen endgültig entschieden.",
    "Ich habe mich für das nicht vollkommen verbindlich entschieden.",
    "Ich habe mich für das nicht bis zum vereinbarten Termin entschieden.",
    "Ich habe mich für das nicht vor dem nächsten Treffen entschieden.",
    "Ich habe mich für das nicht letzte Woche entschieden.",
    "Ich habe mich für das nicht vergangenen Montag entschieden.",
    "Ich habe mich für das nicht zu diesem Zeitpunkt entschieden.",
    "Ich habe mich für die nicht zu teuren Möbel entschieden.",
    // A negation inside the option phrase cannot be told from one before a time phrase without a
    // gender lexicon, so it fails closed even where it qualifies the noun.
    "Ich habe mich für die nicht brennbaren Möbel entschieden.",
    "Ich habe mich für nicht brennbare Möbel entschieden.",
    "Ich habe mich für die nicht besonders gut isolierten Möbel entschieden.",
    "Ich habe mich für die nicht brennbaren möbel entschieden.",
    "I never managed to choose cork.",
    "I never got to choose cork for the walls.",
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
  // Any negation anywhere in the choice or option phrase fails closed (#4684, ADR-0146). Generated
  // adversarially in English and German: before and after the verb, "not to"/"nicht zu", inside
  // and beside the option, time phrases, asides, quotation, hypothesis, modals, double negation.
  "negation anywhere (English)": [
    "I chose not to use Redis.",
    "I chose cork, not felt.",
    "I did not choose cork for the walls.",
    "Not once did I choose cork for the walls.",
    "I never chose cork for the walls.",
    "I chose not to use cork for the walls.",
    "I decided not to go with cork for the walls.",
    "I picked cork, not felt, for the walls.",
    "I opted for cork, not felt, for the walls.",
    "I have not, as yet, chosen a covering for the walls.",
    "I did not pick cork until next week.",
    "Not until next week did I select cork for the walls.",
    "I didn't choose cork for the walls.",
    "I couldn't pick cork for the walls.",
    "I can't decide on cork for the walls.",
    "I didn't not choose cork for the walls.",
    "I neither chose cork nor felt for the walls.",
    "I chose neither cork nor felt for the walls.",
    "I never hesitated to choose cork for the walls.",
    "I no longer chose cork for the walls.",
    "I picked none of the cork samples for the walls.",
    "I selected nothing for the walls except paint.",
    "If I hadn't chosen cork for the walls, the room would be bare.",
    "If I had not chosen cork, the walls would stay bare.",
    "I opted for cork for the walls, which was not my first pick.",
    "I chose the panel that is no thicker than paper for the walls.",
    "I picked the non-flammable panels, not the cork ones, for the walls.",
    'I said, "I never chose cork for the walls."',
    'I told my brother, "I did not choose cork, I chose felt."',
    "I went with cork for the walls and nothing else.",
    "I decided on cork for the walls, though I did not want to.",
    "I had never decided on cork for the walls before today.",
    "Cork for the walls? No, I did not select it.",
    "I'm not sure I would ever choose cork for the walls.",
  ],
  "negation anywhere (German)": [
    "Ich habe mich nicht für Kork entschieden.",
    "Ich habe mich für Kork nicht entschieden.",
    "Ich habe mich für die nicht brennbaren Möbel entschieden.",
    "Ich habe beschlossen, Redis nicht zu nutzen.",
    "Ich habe mich nicht zu diesem Zeitpunkt für Kork entschieden.",
    "Ich habe mich nicht vor Montag für Kork entschieden.",
    "Ich habe mich nicht letzte Woche für Kork entschieden.",
    "Ich habe mich, ehrlich gesagt, nicht für Kork entschieden.",
    "Ich zitiere meine Kollegin: „Wir haben uns nicht für Kork entschieden.“",
    "Ich gebe wieder, was Mia sagte: Sie habe sich nicht für Kork entschieden.",
    "Wenn ich mich nicht für Kork entscheide, nehme ich Filz.",
    "Ich konnte mich nicht für Kork entscheiden.",
    "Ich habe mich nicht nicht für Kork entschieden.",
    "Ich habe mich weder für Kork noch für Filz entschieden.",
    "Ich habe weder Kork noch Filz gewählt.",
    "Ich habe mich für Kork, nicht für Filz entschieden.",
    "Ich habe mich für nicht Kork, sondern Filz entschieden.",
    "Ich habe mich für keinen Belag entschieden.",
    "Ich habe keinen Bodenbelag gewählt.",
    "Ich habe mich nie für Kork entschieden.",
    "Ich habe mich niemals für Kork entschieden.",
    "Ich habe mich für nichts entschieden.",
    "Ich wähle Kork nicht.",
    "Ich wähle nicht Kork, sondern Filz.",
    "Ich habe beschlossen, keine Kunstfaser zu verwenden.",
    "Ich habe nicht den Kork gewählt, sondern den Filz.",
    "Ich habe mich nicht zu Kork entschieden.",
    "Ich habe mich nicht letzte Woche, sondern heute für Kork entschieden.",
    "Ich habe mich noch nicht für Kork entschieden.",
    "Ich zitiere Herrn Weber: „Ich habe mich nicht für Kork entschieden.“",
    "Ich habe mich zwar für Kork entschieden, aber nie für Filz.",
    "Ich nehme den Filz, nicht den Kork.",
    "Ich habe beschlossen, Redis nicht mehr zu nutzen.",
    "Ich habe Kork, nicht Filz gewählt.",
    "Ich habe mich nicht für Kork, sondern für Filz entschieden.",
  ],
};

const SOME: Record<string, readonly string[]> = {
  // Deciding against an option is a decision of its own.
  refusal: ["I decided against cork.", "Ich habe mich gegen Kork entschieden."],
  plain: [
    "I chose cork for the walls.",
    "Ich habe mich für Kork entschieden.",
    "I picked the oak table for the kitchen.",
    "I selected the blue tiles for the bathroom.",
    "I decided on the red sofa for the living room.",
    "I settled on the quiet dishwasher model.",
    "Ich wähle Kork.",
    "Ich habe beschlossen, Redis zu nutzen.",
    "Ich habe Kork gewählt.",
    "Ich habe mich für die brennbaren Möbel entschieden.",
    // "ohne"/"without" is a preposition, not a negation.
    "Ich habe mich für den Stoff ohne Kunstfaser entschieden.",
  ],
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
});

// A reason is tied to a stored decision only in a clear case; every unclear case leaves it unattached,
// because a lost reason costs less than a wrong one (#4684).
const CLEAR_RESTATEMENTS: readonly (readonly [string, string])[] = [
  ["I keep the review interval", "I decided to set the review interval to two weeks"],
  ["I keep the review interval", "I decided to set the review interval at 14 days"],
  ["Ich behalte das Intervall", "Ich habe entschieden, das Intervall auf zwei Wochen zu setzen"],
  ["Ich behalte das Intervall", "Ich habe entschieden, das Intervall auf die zehn Tage zu setzen"],
  ["I keep cork", "I chose cork for the walls"],
  [
    "Ich behalte das Intervall",
    "Ich habe entschieden, das Intervall auf die bisherigen zwei Wochen zu setzen",
  ],
  ["I keep the review interval", "I decided to set the review interval to the usual 14 days"],
  ["I keep the review interval", "I decided to set the review interval to twenty-one days"],
  ["I keep the review interval", "I decided to set the review interval to 2.5 weeks"],
  [
    "Ich behalte das Intervall",
    "Ich habe entschieden, das Intervall auf einundzwanzig Tage zu setzen",
  ],
];

const UNCLEAR_RESTATEMENTS: Record<string, readonly (readonly [string, string])[]> = {
  "a place, not a value": [
    ["I keep the notes", "I decided to put the notes at desk 12"],
    ["Ich behalte die Notizen", "Ich habe entschieden, die Notizen auf den Tisch 12 zu legen"],
    ["I keep the notes", "I decided to put the notes at 12 desks"],
    ["Ich behalte die Notizen", "Ich habe entschieden, die Notizen auf zwei Tische zu legen"],
  ],
  "a value that is no amount": [
    ["Ich behalte das Intervall", "Ich habe entschieden, das Intervall auf Leipzig zu setzen"],
    ["I keep the review interval", "I decided to set the review interval to sixty-something"],
    ["I keep the theme", "I decided to set the theme to dark"],
    ["Ich behalte das Thema", "Ich habe entschieden, das Thema auf dunkel zu stellen"],
  ],
  "more than the amount": [
    ["I keep the interval", "I decided to set the interval to two weeks for the team"],
    [
      "Ich behalte das Intervall",
      "Ich habe entschieden, das Intervall auf zwei Wochen für das Team zu setzen",
    ],
  ],
  "an action of its own": [
    ["I keep cork", "I decided to ban cork for the walls"],
    ["Ich behalte Kork", "Ich habe entschieden, Kork zu verbieten"],
  ],
  "several options": [
    ["I keep cork", "I chose cork for the walls and felt for the floor"],
    ["Ich behalte Kork", "Ich wähle Kork für die Wände und Filz für den Boden"],
  ],
};

const CLEAR_ASIDES: readonly string[] = [
  "I chose cork for the walls (samples are in the shed).",
  "Ich wähle Kork für die Wände (die Muster liegen im Schuppen).",
  "I chose cork for the walls (samples are in the shed and receipts are at home).",
  "Ich wähle Kork für die Wände (die Muster liegen im Schuppen und die Belege sind zu Hause).",
];

const UNCLEAR_ASIDES: readonly string[] = [
  "I chose cork for the walls (oak for the floor).",
  "I chose cork for the walls (see the notes for more details).",
  "I chose cork for the walls (or oak).",
  "Ich wähle Kork für die Wände (Eiche für den Boden).",
  "Ich wähle Kork für die Wände (die Maße für die Wand stehen im Plan).",
];

describe("reason attachment rule (#4684)", () => {
  it.each(CLEAR_RESTATEMENTS)("ties %j to %j", (statement, decision) => {
    expect(restatesDecision(statement, decision)).toBe(true);
  });

  it.each(
    Object.entries(UNCLEAR_RESTATEMENTS).flatMap(([cell, rows]) =>
      rows.map(([statement, decision]) => [cell, statement, decision]),
    ),
  )("%s: ties %j to nothing in %j", (_cell, statement, decision) => {
    expect(restatesDecision(statement, decision)).toBe(false);
  });

  const cork: KnownFact = { id: "m1", body: "I chose cork for the walls", type: "decision" };
  const kork: KnownFact = { id: "m2", body: "Ich wähle Kork für die Wände", type: "decision" };
  const known = (text: string): KnownFact => (text.startsWith("Ich") ? kork : cork);

  it.each(CLEAR_ASIDES)("finds the one decision beside the aside in %j", (text) => {
    expect(decisionStatedBefore([known(text)], text)).toBe(known(text));
  });

  it.each(UNCLEAR_ASIDES)("ties nothing where a bracket may name an option: %j", (text) => {
    expect(decisionStatedBefore([known(text)], text)).toBeUndefined();
  });
});
