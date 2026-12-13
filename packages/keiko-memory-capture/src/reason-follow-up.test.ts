import { describe, expect, it } from "vitest";

import {
  LINEAR_RATIO_MAX,
  measureScaling,
  scalingRatio,
} from "../../../tests/support/property-testing.js";
import type { KnownFact } from "./fact-relation.js";
import {
  decisionRestatedBy,
  withoutBrackets,
  decisionStatedBefore,
  followUpReason,
  reasonedClaims,
  restatesDecision,
} from "./reason-follow-up.js";

describe("followUpReason", () => {
  it.each([
    [["Because it absorbs echoes"], "it absorbs echoes"],
    [["because it absorbs echoes!"], "it absorbs echoes"],
    [["Mainly because it absorbs echoes"], "it absorbs echoes"],
    [["I chose it because it absorbs echoes"], "it absorbs echoes"],
    [["That's because it absorbs echoes"], "it absorbs echoes"],
    [["Well, because it absorbs echoes"], "it absorbs echoes"],
    [["Ok", "Because it absorbs echoes"], "it absorbs echoes"],
    [["The reason is that it absorbs echoes"], "it absorbs echoes"],
    [["The reason is because it absorbs echoes"], "it absorbs echoes"],
    [["My reason: it absorbs echoes"], "it absorbs echoes"],
    [["The reason is: it absorbs echoes"], "it absorbs echoes"],
    [["The main reason for that is that it absorbs echoes"], "it absorbs echoes"],
    [["That's down to the fact that it absorbs echoes"], "it absorbs echoes"],
    [["Weil er Echos schluckt"], "er Echos schluckt"],
    [["Denn er schluckt Echos"], "er schluckt Echos"],
    [["Ich habe mich dafür entschieden, weil er Echos schluckt"], "er Echos schluckt"],
    [["Das habe ich gewählt, weil er Echos schluckt"], "er Echos schluckt"],
    [["Ja", "Weil er Echos schluckt"], "er Echos schluckt"],
    [["Der Grund ist, dass er Echos schluckt"], "er Echos schluckt"],
    [["Der Grund dafür war, dass er Echos schluckt"], "er Echos schluckt"],
    [["Hauptgrund: er schluckt Echos"], "er schluckt Echos"],
    [["Das liegt daran, dass er Echos schluckt"], "er Echos schluckt"],
  ])("reads the reason of %j", (sentences, reason) => {
    expect(followUpReason(sentences)?.reason).toBe(reason);
  });

  it.each([
    [[]],
    [["Ok"]],
    [["I chose cork because it absorbs echoes"]],
    [["Cork because it absorbs echoes"]],
    [["Because of what?"]],
    [["Because it was on sale, I chose oak for the floor"]],
    [["Because it is cheap, I picked oak"]],
    [["Because I chose oak"]],
    [["Weil es billig war, habe ich Eiche gewählt"]],
    [["Weil es billig war, ich nehme Eiche"]],
    [["Da habe ich noch nichts gekauft"]],
    [["Since Monday it rains"]],
    [["The reason is unclear to me"]],
    [["Der Grund ist mir unklar"]],
    [["Grund und Boden sind teuer"]],
    [["Der Grundriss ist fertig"]],
    [["Because ok"]],
    [[`Because ${"x".repeat(301)}`]],
    [["I use Vim", "Because it is fast"]],
    [["Because it was cheap and I took oak"]],
    [["Because I want oak instead"]],
    [["Because the wall needs insulation, use cork"]],
    [["Weil es billig war und ich Eiche nehme"]],
    [["Weil ich lieber Eiche will"]],
    [["Because of you"]],
    [["Because I don't know"]],
    [["Denn es kommt darauf an"]],
    [["Weil ich es nicht weiß"]],
    [["Because it absorbs echoes", "I chose oak for the floor"]],
    [["Because it absorbs echoes", "Please forget the cork choice"]],
    [["Weil er Echos schluckt", "Vergiss die Eiche"]],
    [["Because I don't want it"]],
    [["Weil ich das nicht will"]],
  ])("reads no reason-only message in %j", (sentences) => {
    expect(followUpReason(sentences)).toBeNull();
  });

  it("reads a reason followed by a sentence that chooses or takes back nothing", () => {
    expect(followUpReason(["Because it absorbs echoes", "Thanks a lot"])?.reason).toBe(
      "it absorbs echoes",
    );
  });

  it("keeps the person's sentence verbatim as the evidence", () => {
    expect(followUpReason(["Ok", "  Because it absorbs echoes  "])).toEqual({
      sentence: "Because it absorbs echoes",
      reason: "it absorbs echoes",
    });
  });
});

describe("decisionStatedBefore", () => {
  const cork: KnownFact = { id: "m1", body: "I chose cork for the walls", type: "decision" };
  const kork: KnownFact = { id: "m5", body: "Ich wähle Kork für die Wände", type: "decision" };
  const oak: KnownFact = { id: "m2", body: "I chose oak for the floor", type: "decision" };

  it("finds the one learned decision the previous message states", () => {
    expect(decisionStatedBefore([oak, cork], "Well. I CHOSE CORK FOR THE WALLS.")).toBe(cork);
  });

  it("ties nothing to a previous message that takes something back", () => {
    const wall: KnownFact = { id: "m1", body: "I chose cork for the walls", type: "decision" };
    expect(
      decisionStatedBefore([wall], "I chose cork for the walls. Actually, forget that."),
    ).toBeUndefined();
  });

  it("finds a decision only as whole words of the previous message", () => {
    const short: KnownFact = { id: "m4", body: "I chose oak", type: "decision" };
    expect(decisionStatedBefore([short], "I chose oakwood planks for the shed.")).toBeUndefined();
    expect(decisionStatedBefore([short], "Well, I chose oak, finally.")).toBe(short);
  });

  it.each([
    [cork, "I chose cork for the walls (samples are in the shed)."],
    [kork, "Ich wähle Kork für die Wände (die Muster liegen im Schuppen)."],
    [cork, "I chose cork for the walls [see the photo]."],
  ])("finds the decision beside a bracketed aside that makes no choice (%#)", (known, previous) => {
    expect(decisionStatedBefore([known], previous)).toBe(known);
  });

  it.each(["(", "[", "(a [b "])(
    "reads a message full of unclosed brackets in linear time (%j)",
    (opener) => {
      const scaling = measureScaling({
        build: (size) => `I chose cork for the walls ${opener.repeat(size / opener.length)}`,
        run: (text) => withoutBrackets(text),
        size: 4_000,
        maximumSize: 4_000,
      });
      expect(scaling.measurable, JSON.stringify(scaling)).toBe(true);
      expect(scalingRatio(scaling), JSON.stringify(scaling)).toBeLessThan(LINEAR_RATIO_MAX);
    },
  );

  it("reads a long message without brackets in linear time", () => {
    const scaling = measureScaling({
      build: (size) => `I chose cork for the walls. ${"and the shed is quiet ".repeat(size / 22)}`,
      run: (text) => decisionStatedBefore([cork], text),
      size: 2_000,
      maximumSize: 2_000,
    });
    expect(scaling.measurable, JSON.stringify(scaling)).toBe(true);
    expect(scalingRatio(scaling), JSON.stringify(scaling)).toBeLessThan(LINEAR_RATIO_MAX);
  });

  it("finds a decision by the words it was learned from when its wording differs", () => {
    const learned: KnownFact = {
      id: "m6",
      body: "Cork for the walls",
      evidence: "I'm going with cork for the walls",
      type: "decision",
    };
    expect(decisionStatedBefore([learned], "I'm going with cork for the walls.")).toBe(learned);
  });

  it("matches the decision in its composed Unicode form", () => {
    const wall: KnownFact = { id: "m3", body: "Ich wähle Kork für die Wände", type: "decision" };
    const decomposed = "Ich wähle Kork für die Wände.".normalize("NFD");
    expect(decisionStatedBefore([wall], decomposed)).toBe(wall);
  });

  it.each([
    ["no previous message", [cork], undefined],
    ["a previous message without it", [cork], "I like tea."],
    [
      "two decisions in it",
      [cork, oak],
      "I chose cork for the walls and I chose oak for the floor.",
    ],
    ["a fixed decision", [{ ...cork, fixed: true }], "I chose cork for the walls."],
    [
      "a fact that is no decision",
      [{ ...cork, type: "semantic-fact" as const }],
      "I chose cork for the walls.",
    ],
    ["a fact of unknown type", [{ id: "m1", body: cork.body }], "I chose cork for the walls."],
    ["an empty body", [{ ...cork, body: " . " }], "I chose cork for the walls."],
    [
      "two options a comma lists, one learned",
      [cork],
      "I chose cork for the walls, oak for the floor.",
    ],
    [
      "two choices, one of them learned",
      [cork],
      "I chose cork for the walls and I chose oak for the floor.",
    ],
    ["a second choice in brackets", [cork], "I chose cork for the walls (and oak for the floor)."],
    [
      "a second own choice in brackets",
      [cork],
      "I chose cork for the walls (I picked oak for the floor).",
    ],
    [
      "a second German choice in brackets",
      [kork],
      "Ich wähle Kork für die Wände (und Eiche für den Boden).",
    ],
    ["a second option in brackets", [cork], "I chose cork for the walls (oak for the floor)."],
    ["a German option in brackets", [kork], "Ich wähle Kork für die Wände (Eiche für den Boden)."],
    // A bracket that may give something a purpose is not read as a plain aside.
    [
      "a bracket that gives something a purpose",
      [cork],
      "I chose cork for the walls (see the notes for more details).",
    ],
    [
      "a German bracket that gives something a purpose",
      [kork],
      "Ich wähle Kork für die Wände (die Maße für die Wand stehen im Plan).",
    ],
    [
      "a second choice after an unclosed bracket",
      [cork],
      "I chose cork for the walls (note [I picked oak for the floor].",
    ],
    [
      "two options one verb chose, one learned",
      [cork],
      "I chose cork for the walls and oak for the floor.",
    ],
    [
      "a second choice in another sentence",
      [cork],
      "I chose cork for the walls. I picked oak for the floor.",
    ],
    [
      "two German choices, one of them learned",
      [kork],
      "Ich wähle Kork für die Wände und Eiche für den Boden.",
    ],
    [
      "a second German choice in another sentence",
      [kork],
      "Ich wähle Kork für die Wände. Für den Boden habe ich Eiche gewählt.",
    ],
  ])("ties nothing to %s", (_case, known, previous) => {
    expect(decisionStatedBefore(known, previous)).toBeUndefined();
  });
});

describe("restatesDecision", () => {
  const cork = "I chose cork for the walls";
  const kork = "Ich wähle Kork für die Wände";
  const interval = "I decided to set the review interval to two weeks";
  const intervall = "Ich habe entschieden, das Review-Intervall auf zwei Wochen zu setzen";
  it.each([
    ["I keep cork for the walls", cork],
    ["I'm keeping cork for the walls", cork],
    ["I am sticking with cork for the walls", cork],
    ["I will stay with cork for the walls", cork],
    ["I still choose cork for the walls", cork],
    ["Ich bleibe bei Kork für die Wände", kork],
    ["Ich bleibe dabei, Kork für die Wände", kork],
    ["Ich behalte Kork für die Wände", kork],
    ["Ich habe mich nach wie vor für Kork für die Wände entschieden", kork],
    ["I keep cork", cork],
    ["I keep cork", "I chose the cork for the walls"],
    ["I keep the cork for the walls", cork],
    ["Ich behalte Kreuzungen", "Ich habe mich für Kreuzungen entschieden"],
    ["Ich behalte Kork", kork],
    ["I keep the review interval", interval],
    ["I keep the review interval", "I decided to set the review interval at two weeks"],
    ["I keep the review interval", "I decided to set the review interval at fourteen days"],
    [
      "Ich behalte das Intervall",
      "Ich habe entschieden, das Intervall auf die vierzehn Tage zu setzen",
    ],
    ["I still keep the review interval at two weeks", interval],
    ["I decided to set the review interval to two weeks", interval],
    ["Ich behalte das Review-Intervall", intervall],
    ["Ich behalte das Review-Intervall auf zwei Wochen", intervall],
    ["Ich habe entschieden, das Review-Intervall auf zwei Wochen zu setzen", intervall],
  ])("reads %j as the stored decision said again", (statement, decision) => {
    expect(restatesDecision(statement, decision)).toBe(true);
  });

  it.each([
    ["I do not keep cork for the walls", cork],
    ["I don't keep cork for the walls", cork],
    ["I no longer keep cork for the walls", cork],
    ["I almost kept cork for the walls", cork],
    ["I chose oak for the walls", cork],
    ["I keep cork for the walls and the floor", cork],
    ["I keep my keys in the drawer", cork],
    ["I hate cork for the walls", cork],
    ["Ich nehme keinen Kork für die Wände", kork],
    ["Ich bleibe nicht bei Kork für die Wände", kork],
    ["I keep", "I chose"],
    ["I keep the walls", cork],
    ["I decided to disable automatic updates", "I decided to enable automatic updates"],
    [
      "Ich habe entschieden, automatische Updates zu deaktivieren",
      "Ich habe entschieden, automatische Updates zu aktivieren",
    ],
    ["I decided to set the review interval to three weeks", interval],
    ["I keep cork", "I decided to ban cork"],
    ["I keep notes tied to the trip", "I decided to remove notes tied to the trip"],
    [
      "Ich behalte die Notizen auf dem Tablet",
      "Ich habe entschieden, die Notizen auf dem Tablet zu löschen",
    ],
    ["Ich behalte Kork", "Ich habe entschieden, Kork für die Wände zu verbieten"],
    ["Ich behalte Kork", "Ich habe Kork für die Wände verboten"],
    ["Ich behalte Kork", "Ich habe entschieden, Kork für die Wände auszuschließen"],
    ["Ich behalte Kork", "Ich habe entschieden, Kork auf den Wänden zu verbieten"],
    ["I keep cork", "cork for the walls and felt for the floor"],
    ["I keep cork", "cork for the walls, felt for the floor"],
    [
      "Ich habe entschieden, die automatischen Updates zu deaktivieren",
      "Ich habe entschieden, die automatischen Updates zu aktivieren",
    ],
    ["I keep cork", "I chose cork for the walls and felt for the floor"],
    ["I keep cork", "I chose to avoid cork"],
    ["I keep cork", "I decided to ban cork for the walls"],
    ["I keep automatic updates", "I decided to disable automatic updates"],
    ["I keep the review interval", "I decided to remove the review interval"],
    ["I keep the notes", "I decided to put the notes at home"],
    // Only an amount, with nothing beside it but an article and a unit, is a value.
    ["I keep the notes", "I decided to put the notes at desk 12"],
    ["Ich behalte die Notizen", "Ich habe entschieden, die Notizen auf den Tisch 12 zu legen"],
    ["I keep the theme", "I decided to set the theme to dark"],
    [
      "I keep the review interval",
      "I decided to set the review interval to two weeks for the team",
    ],
    [
      "Ich behalte das Intervall",
      "Ich habe entschieden, das Intervall auf die bisherigen zwei Wochen zu setzen",
    ],
    ["I keep the notes", "I decided to put the notes at home, in the shed, about three times"],
    ["Ich behalte die Notizen", "Ich habe entschieden, die Notizen auf dem Tablet zu lassen"],
    ["Ich behalte Kork", "Ich habe entschieden, Kork zu verbieten"],
    ["I keep the review interval short", interval],
    ["I don't keep the review interval", interval],
    ["I keep two weeks", interval],
    ["I keep the interval", interval],
    ["I keep it", interval],
    ["Ich behalte das Review-Intervall nicht", intervall],
    ["Ich behalte das Review-Intervall für Tests", intervall],
    [
      "I keep wool for the walls, cork for the floor",
      "I chose cork for the walls, wool for the floor",
    ],
  ])("reads %j as no restatement", (statement, decision) => {
    expect(restatesDecision(statement, decision)).toBe(false);
  });

  it("finds only the one changeable decision said again", () => {
    const wall: KnownFact = { id: "m1", body: cork, type: "decision" };
    const statement = "I keep cork for the walls";
    expect(decisionRestatedBy([wall], statement)).toBe(wall);
    expect(decisionRestatedBy([{ ...wall, fixed: true }], statement)).toBeUndefined();
    expect(decisionRestatedBy([{ ...wall, type: "preference" }], statement)).toBeUndefined();
    expect(decisionRestatedBy([wall, { ...wall, id: "m2" }], statement)).toBeUndefined();
  });

  it("finds no decision by what it is about when two decisions are about the same thing", () => {
    const twoWeeks: KnownFact = {
      id: "m1",
      body: "I decided to set the review interval to two weeks",
      type: "decision",
    };
    const oneWeek: KnownFact = {
      id: "m2",
      body: "I decided to set the review interval to one week",
      type: "decision",
    };
    expect(decisionRestatedBy([twoWeeks], "I keep the review interval")).toBe(twoWeeks);
    expect(decisionRestatedBy([twoWeeks, oneWeek], "I keep the review interval")).toBeUndefined();
  });
});

describe("reasonedClaims", () => {
  it("splits the person's own reasoned statements into claim and reason", () => {
    expect(
      reasonedClaims([
        "I keep cork for the walls because it absorbs echoes",
        "Ich bleibe bei Kork für die Wände, weil er Echos schluckt",
        "Because it absorbs echoes",
        "Cork stays because it absorbs echoes",
        "I keep cork for the walls because I want oak instead",
        "I keep cork for the walls since 2019",
        "Ich bleibe bei Kork für die Wände, da drüben",
        "Do I keep cork for the walls because it absorbs echoes?",
      ]),
    ).toEqual([
      {
        sentence: "I keep cork for the walls because it absorbs echoes",
        claim: "I keep cork for the walls",
        reason: "it absorbs echoes",
      },
      {
        sentence: "Ich bleibe bei Kork für die Wände, weil er Echos schluckt",
        claim: "Ich bleibe bei Kork für die Wände",
        reason: "er Echos schluckt",
      },
    ]);
  });
});
