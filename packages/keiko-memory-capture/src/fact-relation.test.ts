import { describe, expect, it } from "vitest";

import {
  factReplacedByStatement,
  compareFacts,
  decideFactRelation,
  mostSimilarFacts,
  statesSameFact,
  type FactRelationLabel,
} from "./fact-relation.js";

describe("compareFacts", () => {
  it.each([
    ["I prefer tabs over spaces", "I prefer tabs over spaces", "same"],
    ["Ich bevorzuge Tabellen", "Bevorzugt Tabellen", "same"],
    ["Bevorzugt Tabellen", "Bevorzugt Tabellen.", "same"],
    ["Für Zahlen bevorzuge ich Tabellen", "Ich bevorzuge Tabellen für Zahlen", "same"],
    ["Mag Tabellen", "Bevorzugt Tabellen", "same"],
    ["Nutzt Excel", "Verwendet Excel", "same"],
    ["I like Python", "I love Python", "same"],
    ["I use Python", "I like Python", "different"],
    ["I use Vim", "I prefer Vim", "different"],
    ["Ich nutze Excel", "Ich bevorzuge Excel", "different"],
    ["Decided on Postgres", "Uses Postgres", "different"],
    ["I prefer tabs over spaces", "I prefer spaces over tabs", "reversed"],
    ["Bevorzugt Tabellen statt Listen", "Bevorzugt Listen statt Tabellen", "reversed"],
    ["PostgreSQL 14", "PostgreSQL 16", "number-changed"],
    ["I have three cats", "I have four cats", "number-changed"],
    ["Ich habe drei Katzen", "Ich habe vier Katzen", "number-changed"],
    ["Ich habe fünf Katzen", "Ich habe zwölf Katzen", "number-changed"],
    ["I have three cats", "I have 4 cats", "number-changed"],
    ["I have 3 cats", "I have forty cats", "number-changed"],
    ["I have three cats", "I have 3 cats", "same"],
    ["Nutzt Node 24 und Vim", "Nutzt Node 26 und Vim", "number-changed"],
    ["Mag Tabellen", "Mag keine Tabellen", "polarity-changed"],
    ["I like tables", "I don't like tables", "polarity-changed"],
    ["Bevorzugt Tabellen für Zahlen", "Bevorzugt Listen für Zahlen", "slot-changed"],
    ["Arbeitet bei Acme", "Arbeitet bei Globex", "slot-changed"],
    ["Bevorzugt Tabellen für Zahlen", "Wohnt in Bonn", "different"],
    [
      "Bevorzugt Tabellen und Listen und Grafiken",
      "Bevorzugt Kaffee und Tee und Wasser",
      "different",
    ],
    ["", "Bevorzugt Tabellen", "different"],
  ])("%s / %s reads %s", (a, b, expected) => {
    expect(compareFacts(a, b)).toBe(expected);
    expect(compareFacts(b, a)).toBe(expected);
  });

  it("never reads a reversal or a changed value as the same fact", () => {
    for (const [a, b] of [
      ["I prefer tabs over spaces", "I prefer spaces over tabs"],
      ["PostgreSQL 14", "PostgreSQL 16"],
    ] as const) {
      expect(statesSameFact(a, b)).toBe(false);
    }
    expect(statesSameFact("Bevorzugt Tabellen", "Bevorzugt Tabellen.")).toBe(true);
  });
});

function decide(
  body: string,
  evidence: string,
  label: FactRelationLabel,
  knownBody: string,
  named = true,
): ReturnType<typeof decideFactRelation> {
  const fact = { id: "old", body: knownBody };
  return decideFactRelation({
    body,
    evidence,
    label,
    known: [fact],
    ...(named ? { related: fact } : {}),
  });
}

describe("decideFactRelation", () => {
  it("confirms a repeat, whatever the model calls it", () => {
    for (const label of ["new", "update", "same", "contradiction"] as const) {
      expect(
        decide("Bevorzugt Tabellen", "Ich bevorzuge Tabellen", label, "Bevorzugt Tabellen"),
      ).toEqual({
        kind: "confirm",
        factId: "old",
      });
    }
  });

  it("replaces on a reversal, a number or a negation, whatever the model calls it", () => {
    expect(
      decide(
        "I prefer spaces over tabs",
        "I prefer spaces over tabs",
        "new",
        "I prefer tabs over spaces",
        false,
      ),
    ).toEqual({
      kind: "supersede",
      factId: "old",
      basis: "reversed",
    });
    expect(decide("PostgreSQL 16", "I use PostgreSQL 16", "new", "PostgreSQL 14", false)).toEqual({
      kind: "supersede",
      factId: "old",
      basis: "number-changed",
    });
    expect(decide("Mag keine Tabellen", "Ich mag keine Tabellen", "same", "Mag Tabellen")).toEqual({
      kind: "supersede",
      factId: "old",
      basis: "polarity-changed",
    });
  });

  it.each([
    ["I have three cats", "I have four cats"],
    ["Ich habe drei Katzen", "Ich habe 4 Katzen"],
  ])("replaces a number written as a word: %s, then %s", (old, next) => {
    expect(decide(next, next, "new", old, false)).toEqual({
      kind: "supersede",
      factId: "old",
      basis: "number-changed",
    });
  });

  it.each([
    ["I have three cats", "I have four dogs"],
    ["I play Final Fantasy Seven", "I play Final Fantasy Eight"],
    ["I play final fantasy seven", "I play final fantasy eight"],
    ["I play Final Fantasy 7", "I play Final Fantasy Eight"],
    ["I like Seven Samurai", "I like Eight Samurai"],
    ["Ich schaue Ocean's Elf gern", "Ich schaue Ocean's Zwölf gern"],
    ["I like the red one", "I like three"],
    ["I have one cat", "I have two cats"],
    ["Ich habe ein Auto", "Ich habe zwei Katzen"],
    ["Ich habe eine Katze", "Ich habe einen Hund"],
  ])("keeps both facts: %s, then %s", (old, next) => {
    expect(decide(next, next, "new", old, false)).toEqual({ kind: "new" });
  });

  it("needs the model's label for a changed word, and the same subject", () => {
    const old = "Bevorzugt Tabellen für Zahlen";
    const next = "Bevorzugt Listen für Zahlen";
    expect(decide(next, "Ich bevorzuge Listen für Zahlen", "update", old)).toEqual({
      kind: "supersede",
      factId: "old",
      basis: "slot-changed",
    });
    expect(decide(next, "Ich bevorzuge Listen für Zahlen", "new", old)).toEqual({ kind: "new" });
    expect(
      decide("Bevorzugt Tabellen für Text", "Ich bevorzuge Tabellen für Text", "update", old),
    ).toEqual({ kind: "new" });
  });

  it("takes a stated change as a change only when the model names the fact", () => {
    const evidence = "Ab jetzt bevorzuge ich Listen";
    const old = "Bevorzugt Tabellen, wenn Zahlen gezeigt werden";
    expect(decide("Bevorzugt Listen", evidence, "update", old)).toEqual({
      kind: "supersede",
      factId: "old",
      basis: "stated-change",
    });
    expect(decide("Bevorzugt Listen", evidence, "new", old)).toEqual({ kind: "new" });
    expect(decide("Bevorzugt Listen", evidence, "update", old, false)).toEqual({ kind: "new" });
  });

  it("replaces what the person is when they state they became something else (#4228)", () => {
    // UI walk: the new role came back labelled "update" and was stored beside the old one, because
    // the two self-descriptions share no word and "seit diesem Monat" read as no change.
    const old = "Ich bin Kreditanalystin bei einer Sparkasse";
    const evidence = "Seit diesem Monat bin ich Teamleiterin Kreditrisiko";
    expect(decide(evidence, evidence, "update", old)).toEqual({
      kind: "supersede",
      factId: "old",
      basis: "stated-change",
    });
    expect(
      decide("I'm a team lead now", "I'm a team lead now", "update", "I am an analyst"),
    ).toEqual({ kind: "supersede", factId: "old", basis: "stated-change" });
    // Without a stated change, without the model's label, or beside another kind of fact, it is new.
    const unchanged = "Ich bin Teamleiterin Kreditrisiko";
    expect(decide(unchanged, unchanged, "update", old)).toEqual({ kind: "new" });
    expect(decide(evidence, evidence, "new", old)).toEqual({ kind: "new" });
    expect(decide(evidence, evidence, "update", "Bevorzugt Tabellen")).toEqual({ kind: "new" });
    expect(decide(evidence, evidence, "update", old, false)).toEqual({ kind: "new" });
  });

  it("does not replace on a label alone", () => {
    expect(
      decide("Wohnt in Bonn", "Ich wohne in Bonn", "contradiction", "Bevorzugt Tabellen"),
    ).toEqual({
      kind: "new",
    });
  });

  // #4698: a "same" label the words do not prove is a new fact, never a dropped one.
  it.each([
    ["Mag Tabellen sehr", "Ich mag Tabellen sehr", "Bevorzugt Tabellen in Berichten", "new"],
    [
      "Backups for Atlas run daily at 02:50",
      "Backups for Atlas run daily at 02:50",
      "Backups for Atlas run at 02:20",
      "new",
    ],
    [
      "Atlas does not use PostgreSQL",
      "Atlas does not use PostgreSQL",
      "Atlas uses PostgreSQL",
      "new",
    ],
    ["Team B owns the release", "Team B owns the release", "Team A owns the release", "new"],
  ] as const)(
    "keeps %s labelled same without proof as a new fact",
    (body, evidence, related, kind) => {
      expect(decide(body, evidence, "same", related).kind).toBe(kind);
    },
  );

  it("never confirms a fact that repeats its words in another order", () => {
    const known = "Anna likes Berta";
    const body = "Anna likes Berta and Berta likes Anna";
    expect(statesSameFact(known, body)).toBe(false);
    expect(statesSameFact(body, known)).toBe(false);
    expect(decide(body, body, "same", known).kind).not.toBe("confirm");
  });

  it.each([
    ["Anna reports to Berta", "Berta reports to Anna"],
    ["Atlas replaced Borealis", "Borealis replaced Atlas"],
  ])("never confirms the same words in another order: %s / %s", (known, body) => {
    expect(decide(body, body, "same", known).kind).not.toBe("confirm");
    expect(decide(body, body, "new", known).kind).not.toBe("confirm");
    expect(statesSameFact(known, body)).toBe(false);
    expect(statesSameFact(body, known)).toBe(false);
  });

  it("still confirms a proven restatement", () => {
    expect(
      decide("Bevorzugt Tabellen.", "Bevorzugt Tabellen", "same", "Bevorzugt Tabellen").kind,
    ).toBe("confirm");
  });
});

describe("mostSimilarFacts", () => {
  it("shows the facts that read most like the message, within the limit", () => {
    const known = [
      { id: "a", body: "Wohnt in Bonn" },
      { id: "b", body: "Bevorzugt Tabellen" },
      { id: "c", body: "Bevorzugt Tabellen für Zahlen" },
    ];
    expect(mostSimilarFacts("Ich bevorzuge Tabellen", known, 2).map((fact) => fact.id)).toEqual([
      "b",
      "c",
    ]);
    expect(mostSimilarFacts("", known, 2)).toEqual([]);
  });

  it("does not read two unrelated preferences as one slot", () => {
    expect(compareFacts("Bevorzugt Tabellen", "Bevorzugt Tee")).toBe("different");
  });

  it.each([
    ["Arbeitet mit Excel", "Arbeitet mit Word"],
    ["Works with Python", "Works with Go"],
    ["Wohnt in Berlin", "Arbeitet in Berlin"],
    ["Lives in Bonn", "Works in Bonn"],
  ])("does not read %s and %s as one value replacing another", (a, b) => {
    expect(compareFacts(a, b)).toBe("different");
    expect(compareFacts(b, a)).toBe("different");
  });

  it.each([
    ["Arbeitet bei Acme", "Arbeitet für Globex"],
    ["Works at Acme", "Works at Globex"],
    ["Heißt Alex", "Heisst Sam"],
  ])("reads %s and %s as one single-value slot", (a, b) => {
    expect(compareFacts(a, b)).toBe("slot-changed");
  });

  it("reads a new home as a new value of one slot", () => {
    expect(compareFacts("Wohnt in Berlin", "Wohnt in Hamburg")).toBe("slot-changed");
  });

  it("tells languages and versions apart", () => {
    expect(compareFacts("Nutzt C#", "Nutzt C++")).not.toBe("same");
    expect(compareFacts("Nutzt Python 3.3", "Nutzt Python 3")).toBe("number-changed");
  });

  it("never replaces a fixed fact, however certain the change", () => {
    const known = [{ id: "m1", body: "Nutzt Jira", fixed: true }];
    expect(
      decideFactRelation({
        body: "Nutzt kein Jira",
        evidence: "Ich nutze kein Jira",
        label: "update",
        known,
      }),
    ).toEqual({ kind: "new" });
  });

  it.each([
    ["Nutzt Word für Berichte", "Ich nutze Word für Berichte", "Nutzt Excel für Berichte"],
    ["Arbeitet bei Acme mit Word", "Ich arbeite bei Acme mit Word", "Arbeitet bei Acme mit Excel"],
    ["Mag Listen für Zahlen", "Ich mag Listen für Zahlen", "Mag Tabellen für Zahlen"],
  ])("keeps both on a label alone when %s may stand beside the old fact", (body, evidence, old) => {
    expect(decide(body, evidence, "update", old)).toEqual({ kind: "new" });
  });

  it.each([
    ["Arbeitet bei Globex", "Ich arbeite bei Globex", "Arbeitet bei Acme"],
    ["Wohnt in Hamburg", "Ich wohne in Hamburg", "Wohnt in Berlin"],
    [
      "Bevorzugt Listen für Zahlen",
      "Ich bevorzuge Listen für Zahlen",
      "Bevorzugt Tabellen für Zahlen",
    ],
  ])("replaces a one-at-a-time value on a label: %s", (body, evidence, old) => {
    expect(decide(body, evidence, "update", old)).toEqual({
      kind: "supersede",
      factId: "old",
      basis: "slot-changed",
    });
  });

  it.each([
    ["Ich arbeite jetzt bei Foo", "Arbeitet bei Acme"],
    ["Ich arbeite inzwischen bei Foo", "Arbeitet bei Acme"],
    ["Ich wohne jetzt in Köln", "Wohnt in Berlin"],
    ["I now work at Foo", "Works at Acme"],
  ])("lets a stated move with a word between replace the value: %s", (statement, old) => {
    expect(factReplacedByStatement(statement, [{ id: "old", body: old }])).toMatchObject({
      id: "old",
    });
  });

  it.each([
    ["Ich nutze jetzt auch Python", "Nutzt Excel"],
    ["I also like Python now", "Likes Excel"],
    ["Ich arbeite jetzt auch bei Foo", "Arbeitet bei Acme"],
  ])("keeps the old fact when %s only adds to it", (statement, old) => {
    expect(factReplacedByStatement(statement, [{ id: "old", body: old }])).toBeNull();
    expect(decide(statement, statement, "update", old)).toEqual({ kind: "new" });
  });

  it.each([
    ["Wohnt in der Türkei", "Wohnt in der Schweiz"],
    ["Arbeitet bei der Sparkasse", "Arbeitet bei der Volksbank"],
    ["Lives in San Francisco", "Lives in San Diego"],
    ["Wohnt in Bad Homburg", "Wohnt in Bad Soden"],
  ])("reads the whole value of a slot: %s", (body, old) => {
    expect(decide(body, body, "update", old)).toMatchObject({ kind: "supersede" });
  });

  it.each([
    ["Mag heiße Schokolade", "Mag heißen Kaffee"],
    ["Uses a tool called Jira", "Uses a tool called Slack"],
    ["Bevorzugt kurze Antworten in Meetings", "Bevorzugt lange Antworten in Chats"],
  ])("does not read %s as a one-at-a-time value", (body, old) => {
    expect(decide(body, body, "update", old)).toEqual({ kind: "new" });
  });

  it.each([
    [
      "Das war falsch. Ich arbeite in Düsseldorf.",
      "Ich arbeite in Düsseldorf.",
      "Ich arbeite in Köln.",
    ],
    ["Correction: I work in Leeds.", "I work in Leeds.", "I work in York."],
    ["Korrektur: ich wohne in Bonn.", "Ich wohne in Bonn.", "Ich wohne in Bonn-Beuel."],
  ])("replaces a known fact the person corrects: %s", (evidence, body, old) => {
    for (const label of ["update", "contradiction"] as const) {
      expect(decide(body, evidence, label, old)).toMatchObject({
        kind: "supersede",
        factId: "old",
      });
    }
    expect(decide(body, evidence, "new", old)).toEqual({ kind: "new" });
  });

  it.each([
    [
      "I use the Everforest theme in my editor again.",
      "I switched to the Kanagawa theme in my editor.",
    ],
    ["Ich arbeite wieder mit Vim als Editor.", "Ich arbeite mit Helix als Editor."],
  ])("replaces the value a person returns from: %s", (statement, old) => {
    expect(decide(statement, statement, "update", old)).toMatchObject({
      kind: "supersede",
      factId: "old",
    });
  });

  it("reads a changed value phrase of a chosen preference as a changed preference", () => {
    const statement = "Ich bevorzuge Tabellen mit Summenzeile, wenn du mir Zahlen zeigst.";
    const old = "Ab jetzt bevorzuge ich Listen mit Nummerierung, wenn du mir Zahlen zeigst.";
    expect(decide(statement, statement, "update", old)).toEqual({
      kind: "supersede",
      factId: "old",
      basis: "slot-changed",
    });
    expect(decide(statement, statement, "new", old)).toEqual({ kind: "new" });
  });

  it.each([
    ["Bevorzugt Tee am Morgen", "Bevorzugt Kaffee am Abend"],
    ["Prefers tea in the morning", "Prefers coffee in the evening"],
    ["Bevorzugt Python für Skripte", "Bevorzugt Skripte mit Bash"],
  ])("keeps a preference whose context changes with its value: %s / %s", (body, old) => {
    expect(decide(body, body, "update", old)).toEqual({ kind: "new" });
  });

  it.each([
    ["Das war falsch.", "supersede"],
    ["Correction:", "supersede"],
    ["Hallo zusammen.", "new"],
    ["Das war falsch?", "new"],
    ["Korrektur?", "new"],
    ["Das war falsch mit dem Termin am Montag in Bonn.", "new"],
  ])("reads the remark %s before a corrected fact (#4223)", (remark, kind) => {
    const known = { id: "old", body: "Ich arbeite in Köln." };
    const decision = decideFactRelation({
      body: "Ich arbeite in Düsseldorf.",
      evidence: "Ich arbeite in Düsseldorf.",
      label: "contradiction",
      related: known,
      known: [known],
      remark,
    });
    expect(decision.kind).toBe(kind);
  });

  it.each([
    ["Ich arbeite im Projekt Atlas an der Korrektur.", "Ich arbeite im Projekt Atlas in Köln."],
    ["I work on the correction for Atlas.", "I work on Atlas in Cologne."],
  ])("never reads the noun in %s as a correction", (body, old) => {
    for (const label of ["update", "contradiction"] as const) {
      expect(decide(body, body, label, old)).toEqual({ kind: "new" });
    }
  });

  it.each([
    ["Plays guitar", "I play guitar again", "Plays piano"],
    ["Isst Pizza", "Ich esse wieder Pizza", "Isst Pasta"],
    ["Mag Pizza", "Ich mag eigentlich Pizza", "Mag Pasta"],
    ["Trinkt Tee", "Ich trinke Tee, back to back Meetings", "Trinkt Kaffee"],
    [
      "Nutzt Python auf Linux",
      "Ich korrigiere Klausuren mit Python auf Linux",
      "Nutzt Java auf Linux",
    ],
    ["Ich nutze auch Python.", "Eigentlich nutze ich auch Python.", "Nutzt Excel"],
  ])("keeps %s beside %s when nothing says the old value ended", (body, evidence, old) => {
    for (const label of ["update", "contradiction"] as const) {
      expect(decide(body, evidence, label, old)).toEqual({ kind: "new" });
    }
  });

  it.each([
    ["Ich spiele eigentlich Gitarre am Freitag", "Ich spiele Klavier am Freitag"],
    ["I actually use Python on Linux", "I use Java on Linux"],
    ["I use Python on Linux again", "I use Java on Linux"],
  ])("keeps the old fact when a statement %s names no change", (statement, old) => {
    expect(factReplacedByStatement(statement, [{ id: "old", body: old }])).toBeNull();
  });

  it.each([
    ["Bevorzugt Tee morgens im Büro", "Bevorzugt Kaffee abends im Büro"],
    ["Bevorzugt Tabellen mit Summen", "Bevorzugt Summen mit Listen"],
    ["Bevorzugt kurze knappe klare Antworten", "Bevorzugt lange Antworten"],
  ])("keeps %s beside %s: no single value differs", (body, old) => {
    expect(decide(body, body, "update", old)).toEqual({ kind: "new" });
  });

  it("keeps a preference in another context on a stated change", () => {
    expect(
      factReplacedByStatement("I now prefer light mode in the terminal", [
        { id: "old", body: "Prefers dark mode in the editor" },
      ]),
    ).toBeNull();
  });

  it.each([
    ["I also run 10 km", "I run 5 km"],
    ["Ich laufe auch 10 km", "Ich laufe 5 km"],
  ])("keeps both when %s only adds to %s (#4212)", (statement, old) => {
    expect(factReplacedByStatement(statement, [{ id: "old", body: old }])).toBeNull();
    for (const label of ["new", "update", "contradiction"] as const) {
      expect(decide(statement, statement, label, old)).toEqual({ kind: "new" });
    }
    expect(decide(old, old, "new", old)).toEqual({
      kind: "confirm",
      factId: "old",
    });
  });

  // An "also" never protects a reversed fact: only a changed value can be an addition.
  it.each([
    ["I also don't like tables", "I like tables"],
    ["Ich mag auch keine Tabellen", "Ich mag Tabellen"],
  ])("still replaces %s over %s although it says also (#4212)", (statement, old) => {
    expect(compareFacts(statement, old)).toBe("polarity-changed");
    expect(decide(statement, statement, "new", old)).toEqual({
      kind: "supersede",
      factId: "old",
      basis: "polarity-changed",
    });
    expect(factReplacedByStatement(statement, [{ id: "old", body: old }])?.id).toBe("old");
  });

  it("keeps a preference in another context on a labelled stated change (#4212)", () => {
    expect(
      decide(
        "Prefers light mode in the terminal",
        "I now prefer light mode in the terminal",
        "update",
        "Prefers dark mode in the editor",
      ),
    ).toEqual({ kind: "new" });
  });

  it.each([
    ["I use Java at home and Python at work", "I use Python at home and Java at work"],
    ["I have 2 cats and 3 dogs", "I have 3 cats and 2 dogs"],
  ])("never reads a reassigned clause as the same fact: %s / %s (#4212)", (a, b) => {
    expect(compareFacts(a, b)).toBe("reassigned");
    expect(statesSameFact(a, b)).toBe(false);
    expect(decide(a, a, "same", b)).not.toMatchObject({ kind: "confirm" });
  });

  it.each([
    ["I use Java and Python", "I use Python and Java"],
    ["I have cats and 2 dogs", "I have 2 dogs and cats"],
    ["Tabellen und Listen", "Listen und Tabellen"],
  ])("still reads a reordered list as the same fact: %s (#4212)", (a, b) => {
    expect(compareFacts(a, b)).toBe("same");
  });

  it("does not let a semantic duplicate swallow another kind of predicate (#4212)", () => {
    expect(statesSameFact("I use Python", "I like Python")).toBe(false);
    expect(statesSameFact("I like Python", "I use Python")).toBe(false);
  });

  it("stays linear on one long word", () => {
    const word = "a".repeat(50_000);
    const started = performance.now();
    expect(compareFacts(`Nutzt ${word}`, "Nutzt Excel")).toBe("different");
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("still replaces a use on a stated change", () => {
    expect(
      decide(
        "Nutzt jetzt Word für Berichte",
        "Ich nutze jetzt Word für Berichte",
        "update",
        "Nutzt Excel für Berichte",
      ),
    ).toMatchObject({ kind: "supersede", factId: "old" });
  });
});
