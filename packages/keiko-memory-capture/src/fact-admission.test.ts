import { describe, expect, it } from "vitest";

import {
  admitProposedFact,
  mayResolvePreviousTurn,
  reasonNamesOtherPerson,
  type FactAdmission,
  type FactDropReason,
} from "./fact-admission.js";
import { originalSpan } from "./evidence.js";
import { isBareRuleAnnouncement } from "./fact-admission-guards.js";

function admit(text: string, evidence: string, body = evidence, about = "self"): FactAdmission {
  return admitProposedFact({ body, evidence, about }, text);
}

function reasonOf(
  text: string,
  evidence: string,
  body = evidence,
  about = "self",
): FactDropReason | null {
  const admission = admit(text, evidence, body, about);
  return admission.admitted ? null : admission.reason;
}

it.each([
  ["Es beginnt hier.", true],
  ["Danke\n  Sie beginnen gleich.", true],
  ["A note. They begin here.", true],
  ["A note, and It begins here.", true],
  ["A note: (They begin here.)", true],
  ["I use Vim.", false],
  ["I like It here.", false],
  ["Siegel und Items bleiben hier.", false],
] as const)(
  "checks every possible pronoun clause before requesting the previous turn: %s",
  (text, expected) => {
    expect(mayResolvePreviousTurn(text)).toBe(expected);
  },
);

describe("admitProposedFact", () => {
  it.each([
    ["Ich bevorzuge Tabellen, wenn du mir Zahlen zeigst.", "Ich bevorzuge Tabellen"],
    [
      "Ich bevorzuge Tabellen, wenn du mir Zahlen zeigst.",
      "Ich bevorzuge Tabellen, wenn du mir Zahlen zeigst.",
    ],
    ["Can you help? Ich bevorzuge Tabellen. Thanks.", "Ich bevorzuge Tabellen."],
    [
      "Frau Ostrander rechnet alles in Excel, ich führe meine Zahlen immer im Wiki.",
      "ich führe meine Zahlen immer im Wiki",
    ],
    [
      "If I preferred tables, I would have told you. I actually like plain text.",
      "I actually like plain text",
    ],
    ["Ab jetzt bevorzuge ich Listen.", "Ab jetzt bevorzuge ich Listen"],
    ["I'm a data engineer.", "I'm a data engineer"],
    ["Ich bin Team Lead im Controlling.", "Ich bin Team Lead im Controlling"],
    ["Mein Editor ist Vim.", "Mein Editor ist Vim"],
  ])("admits %s", (text, evidence) => {
    expect(admit(text, evidence).admitted).toBe(true);
  });

  it.each<[string, string, string, FactDropReason]>([
    ["no span", "Ich mag Tabellen.", "", "no-evidence"],
    ["a span elsewhere", "Ich mag Tabellen.", "Ich mag Listen", "evidence-not-verbatim"],
    ["a different case", "Ich mag Tabellen.", "ich mag tabellen", "evidence-not-verbatim"],
    // #4206: the provider projection masks an identifier before the model reads the words, so the
    // model's quote holds the placeholder where the person wrote it. The reason is the identifier.
    [
      "a quote with a masked IBAN",
      "Ich zahle von DE89 3704 0044 0532 0130 00.",
      "Ich zahle von [REDACTED]",
      "personal-identifier",
    ],
    [
      "a quote whose masked span is no identifier",
      "Ich mag Tabellen mit Rahmen.",
      "Ich mag [REDACTED] mit Rahmen",
      "evidence-not-verbatim",
    ],
    [
      "a quote ending in a masked IBAN",
      "Mein Konto: Ich zahle von DE89 3704 0044 0532 0130 00. Danke.",
      "Ich zahle von [REDACTED]",
      "personal-identifier",
    ],
    // A made-up quote cannot borrow an identifier said in another sentence of the message.
    [
      "a masked quote opening a sentence after an IBAN elsewhere",
      "Meine IBAN ist DE89 3704 0044 0532 0130 00. Ich mag Tee.",
      "[REDACTED] mag Tee",
      "evidence-not-verbatim",
    ],
    [
      "a masked quote closing a sentence before an IBAN elsewhere",
      "Ich mag Tee. Meine IBAN ist DE89 3704 0044 0532 0130 00.",
      "Ich mag [REDACTED]",
      "evidence-not-verbatim",
    ],
    [
      "a masked quote whose other parts the person never said",
      "Ich zahle von DE89 3704 0044 0532 0130 00.",
      "Ich zahle gern von [REDACTED]",
      "evidence-not-verbatim",
    ],
    // The projection masks a JSON value holding an identifier whole: the quote is the placeholder.
    [
      "a wholly masked quote of a message with an IBAN",
      "M1_DENIED_IBAN: I pay from DE89 3704 0044 0532 0130 00.",
      "[REDACTED]",
      "personal-identifier",
    ],
    [
      "a wholly masked quote of a message without an identifier",
      "Ich mag Tabellen mit Rahmen.",
      "[REDACTED]",
      "evidence-not-verbatim",
    ],
    [
      "a span over two sentences",
      "Ich mag Tabellen. Ich mag Listen.",
      "Ich mag Tabellen. Ich mag Listen",
      "not-clause-boundary",
    ],
    ["half a clause", "Ich mag Tabellen nicht.", "Ich mag Tabellen", "not-clause-boundary"],
    ["a question", "Ich mag Tabellen, oder?", "Ich mag Tabellen", "question"],
    ["a quote", 'Er schrieb: "Ich mag Tabellen" in die Mail.', "Ich mag Tabellen", "quoted"],
    ["a German quote", "Der Satz „Ich mag Tabellen“ steht dort.", "Ich mag Tabellen", "quoted"],
    [
      "a hypothetical",
      "If I preferred tables, I would have told you.",
      "I would have told you",
      "hypothetical",
    ],
    [
      "a German hypothetical",
      "Wenn ich Tabellen mag, sage ich es.",
      "Wenn ich Tabellen mag",
      "hypothetical",
    ],
    ["a subjunctive", "Ich würde Tabellen nehmen.", "Ich würde Tabellen nehmen", "hypothetical"],
    [
      "irony",
      "Klar, ich liebe es ja total, wenn Besprechungen um sieben Uhr anfangen.",
      "ich liebe es ja total",
      "ironic",
    ],
    ["a joke marker", "Ich liebe Montage, haha.", "Ich liebe Montage", "ironic"],
    [
      "doubt",
      "For minutes I always use Word, although no, I never use Word for that, I honestly do not know.",
      "For minutes I always use Word",
      "uncertain",
    ],
    ["a denial", "Es stimmt nicht, dass ich Tabellen mag.", "ich Tabellen mag", "negated-context"],
    ["reported speech", "Er sagte, ich mag Tabellen.", "ich mag Tabellen", "negated-context"],
    [
      "a polite request",
      "Erklaere mir bitte kurz, was Apache Kafka ist.",
      "Erklaere mir bitte kurz",
      "request",
    ],
    [
      "an English request",
      "Please give me a short summary.",
      "Please give me a short summary",
      "request",
    ],
    ["a bare German request", "Zeig mir die Zahlen.", "Zeig mir die Zahlen", "request"],
    ["a bare English request", "Show me the numbers.", "Show me the numbers", "request"],
    [
      "an opinion about others",
      "Ich glaube, Kunden lieben Tabellen.",
      "Kunden lieben Tabellen",
      "uncertain",
    ],
    [
      "a past habit",
      "Früher habe ich Excel genutzt.",
      "Früher habe ich Excel genutzt",
      "past-statement",
    ],
    ["a German perfect", "Ich habe Excel genutzt.", "Ich habe Excel genutzt", "past-statement"],
    ["an English past", "I used to work in Berlin.", "I used to work in Berlin", "past-statement"],
    ["someone beside me", "Anna und ich nutzen Jira.", "Anna und ich nutzen Jira", "we-statement"],
    ["a pronoun", "Ich weiss, sie mag Tabellen.", "Ich weiss, sie mag Tabellen", "third-party"],
    [
      "a role pointing at one person",
      "Ich schreibe dem Kunden immer formell.",
      "Ich schreibe dem Kunden immer formell",
      "third-party",
    ],
    ["a group", "Wir nutzen Tabellen.", "Wir nutzen Tabellen", "we-statement"],
    [
      "an English group",
      "We decided to release on Tuesdays.",
      "We decided to release on Tuesdays",
      "we-statement",
    ],
    [
      "no first person",
      "Sie beginnen immer mit einer Zusammenfassung.",
      "Sie beginnen immer mit einer Zusammenfassung",
      "no-first-person",
    ],
    [
      "a titled person",
      "Frau Ostrander rechnet und ich auch.",
      "Frau Ostrander rechnet und ich auch",
      "third-party",
    ],
    [
      "a relation",
      "Mein Kollege Peter bevorzugt Tabellen.",
      "Mein Kollege Peter bevorzugt Tabellen",
      "third-party",
    ],
    ["an English relation", "My wife prefers tables.", "My wife prefers tables", "third-party"],
  ])("drops %s", (_case, text, evidence, reason) => {
    expect(reasonOf(text, evidence)).toBe(reason);
  });

  it.each([
    ["hate", "Ich hasse Excel.", "Ich hasse Excel", "Nutzt Excel"],
    ["avoid", "I avoid Excel.", "I avoid Excel", "Uses Excel"],
    ["without", "Ich nutze Jira ohne Plugins.", "Ich nutze Jira ohne Plugins", "Nutzt Plugins"],
  ])("does not let a body invert %s", (_case, text, evidence, body) => {
    expect(reasonOf(text, evidence, body)).toBe("polarity-changed");
  });

  it("reads a decomposed umlaut like the composed one", () => {
    const text = "Ich wu\u0308rde Tabellen nehmen.";
    expect(reasonOf(text, "Ich wu\u0308rde Tabellen nehmen")).toBe("hypothetical");
  });

  it("does not judge a sentence-ending fact by the sentence after it", () => {
    const text = "Ich mag Tabellen. Meinst du das ernst?";
    expect(reasonOf(text, "Ich mag Tabellen.")).toBeNull();
  });

  it("keeps a person's own role and a change they made", () => {
    expect(reasonOf("Ich bin Manager.", "Ich bin Manager")).toBeNull();
    expect(reasonOf("Ich habe zu Listen gewechselt.", "Ich habe zu Listen gewechselt")).toBeNull();
  });

  it.each(["other", "unclear", "", "SELF?"])("drops a fact labelled %s", (about) => {
    expect(reasonOf("Ich mag Tabellen.", "Ich mag Tabellen", "Mag Tabellen", about)).toBe(
      "not-self",
    );
  });

  it("accepts the label in any case", () => {
    expect(admit("Ich mag Tabellen.", "Ich mag Tabellen", "Mag Tabellen", " Self ").admitted).toBe(
      true,
    );
  });

  it.each([
    ["a word the person did not use", "Bevorzugt Kaffee"],
    ["only framing", "Bevorzugt"],
    ["a translation", "Prefers spreadsheets"],
    ["a paraphrase about the user", "Der Benutzer mag Tabellen"],
  ])("admits the person's words whatever the model's statement has: %s", (_case, body) => {
    expect(admit("Ich mag Tabellen.", "Ich mag Tabellen", body)).toMatchObject({
      admitted: true,
      claim: "Ich mag Tabellen",
    });
  });

  it("does not admit a body that drops or adds a negation", () => {
    expect(reasonOf("Ich mag keine Tabellen.", "Ich mag keine Tabellen", "Mag Tabellen")).toBe(
      "polarity-changed",
    );
    expect(reasonOf("Ich mag Tabellen.", "Ich mag Tabellen", "Mag keine Tabellen")).toBe(
      "polarity-changed",
    );
    expect(reasonOf("I don't like tables.", "I don't like tables", "Likes tables")).toBe(
      "polarity-changed",
    );
  });

  it("allows a predicate word the person did not use", () => {
    expect(admit("Ich will Tabellen.", "Ich will Tabellen", "Bevorzugt Tabellen").admitted).toBe(
      true,
    );
  });

  it("marks a change without a subject, and gives it less confidence", () => {
    const subjectless = admit(
      "Ab jetzt lieber Listen.",
      "Ab jetzt lieber Listen",
      "Bevorzugt Listen",
    );
    const stated = admit("Ich bevorzuge Listen.", "Ich bevorzuge Listen", "Bevorzugt Listen");
    expect(subjectless).toMatchObject({ admitted: true, subjectless: true });
    expect(stated).toMatchObject({ admitted: true, subjectless: false });
    if (subjectless.admitted && stated.admitted) {
      expect(subjectless.confidence).toBeLessThan(stated.confidence);
      expect(stated.confidence).toBeLessThanOrEqual(0.9);
    }
  });

  it("does not take an oversized span", () => {
    const evidence = `Ich mag ${"sehr ".repeat(100)}Tabellen`;
    expect(reasonOf(`${evidence}.`, evidence)).toBe("evidence-too-long");
  });

  it("stays linear on an adversarial message", () => {
    const text = `${"ich ".repeat(50_000)}.`;
    const started = performance.now();
    expect(admit(text, "nicht da").admitted).toBe(false);
    expect(admit(text, "ich ich").admitted).toBe(false);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it.each([
    ["a reason about things", "Ich nutze Tabellen, weil sie übersichtlich sind."],
    ["an English reason about things", "I use spreadsheets because they are consistent."],
    ["a reason about a tool", "Ich nutze Vim, weil er schneller ist."],
    ["the formal address", "Ich schicke Ihnen meine Zahlen immer als Tabelle."],
    ["a kind of work", "Ich arbeite mit Kunden."],
    ["a style toward a kind of person", "Ich schreibe Kunden immer formell."],
    ["a decision made", "I decided on a local queue."],
    ["a switch made", "I switched to Linux."],
    ["a compound role", "I work on customer tickets."],
    ["a noun that starts like a participle", "Ich habe ein Gerät mit Touch."],
    ["a habit", "Ich habe eine Gewohnheit, morgens zu planen."],
    ["an earlier time inside the reason", "Ich nutze Excel, weil es früher schneller war."],
    ["a hyphenated compound", "Ich nutze no-code Werkzeuge."],
    ["a present verb ending like a past one", "Ich arbeite mit Excel."],
    ["a present verb that keeps its stem", "Ich verwalte die Budgets."],
    ["a wish of the person", "Ich nutze Jira, weil ich es so will."],
    ["an own wish without a repeated subject", "Ich nutze Excel und möchte Tabellen."],
    ["an own wish after aber", "Ich nutze Vim, möchte aber Emacs."],
    ["an English own wish", "I use vim and want plugins."],
    ["a relative clause that says something", "I use vim, which says nothing."],
    ["a future reason", "I use Jira because it will scale."],
    ["a hyphenated role compound", "Ich bearbeite die Kunden-Tickets."],
    ["another hyphenated role compound", "Ich mag die Mitarbeiter-App."],
    ["a title-case product name", "Ich nutze ein Customer Relationship Tool."],
    ["a present verb ending in ed", "I embed fonts in my slides."],
    ["a migration made", "I migrated to Postgres."],
    ["an installation made", "I installed Obsidian."],
    ["a start made", "I started using vim."],
    ["a German migration made", "Ich migrierte zu Postgres."],
    ["a perfect migration", "Ich habe zu Postgres migriert."],
    ["a present verb with a stem t", "Ich halte Vorträge."],
    ["a comparison in the reason", "I use Vim because it feels like home."],
    ["an impersonal finding", "Ich nutze Google, weil man dort alles findet."],
    ["a passive decision", "Ich nutze Excel, weil es so entschieden wurde."],
    ["a tool's need", "Ich nutze Vim, weil das Tool es so will."],
    ["two own clauses", "Ich mag Tabellen und ich nutze Excel."],
    ["two own English clauses", "I like Vim and I use Linux."],
    ["a relative what", "Ich nutze das, was funktioniert."],
    ["a habit", "I'm used to Vim."],
    ["an appreciation", "Ich schätze Klarheit."],
    ["a way of thinking", "Ich denke in Tabellen."],
    ["a belief in a method", "I believe in testing."],
    ["a preposition before me", "Für mich sind Listen besser."],
    ["a replacement made", "Ich habe Excel durch Python ersetzt."],
    ["a choice made", "Ich habe Python gewählt."],
    ["leading a team", "Ich leite das Team."],
    ["leading an English team", "I lead this team."],
    ["managing a team", "I manage this team of five."],
    ["owning a team", "Ich verantworte das Team Kredit."],
    ["belonging to a team", "I'm part of this team."],
    ["a client tool", "I use this client for Git."],
    ["a job title", "My job title is manager."],
    ["an employer", "I'm an employee of Foo."],
    ["a field of law", "Ich bin ein Anwalt für Steuerrecht."],
    ["living with code", "I live with legacy code."],
    ["living with pets", "I live with two cats."],
    ["a job as partner", "I am married to my job."],
    ["a value with one object", "Ich schätze klare Strukturen."],
  ])("keeps a genuine fact with %s", (_, text) => {
    const evidence = text.slice(0, -1);
    expect(reasonOf(text, evidence)).toBeNull();
  });

  it.each<[string, string, FactDropReason]>([
    ["a pronoun in the claim", "Ich arbeite gern mit ihr.", "third-party"],
    ["a claim-opening pronoun", "Er hilft mir bei Excel.", "third-party"],
    ["an English pronoun in the claim", "I work with her on reports.", "third-party"],
    ["a pointed role", "Ich telefoniere jeden Tag mit dem Kunden.", "third-party"],
    ["a family word without a possessive", "Ich hole Tochter jeden Tag ab.", "third-party"],
    ["someone else's wish", "Ich nutze Jira, weil Anna es wollte.", "third-party"],
    ["someone else's present wish", "Ich nutze Jira, weil Anna es so will.", "third-party"],
    ["someone telling the person", "Ich nutze Jira, weil Anna es mir sagte.", "third-party"],
    ["an English wish of another", "I use Jira because Sam asked for it.", "third-party"],
    ["a pronoun after a colon", "Ich nutze Vim: Er hilft mir.", "third-party"],
    [
      "another's wish beside an own one",
      "Ich nutze Excel, weil ich es will und Anna es mag.",
      "third-party",
    ],
    ["a recommendation of another", "Ich nutze Excel, weil Peter es empfiehlt.", "third-party"],
    ["a partner", "Ich lebe mit Peter zusammen.", "third-party"],
    ["a spouse", "Ich bin mit Anna verheiratet.", "third-party"],
    ["an English spouse", "I'm married to Sam.", "third-party"],
    ["a role toward another", "Ich bin der Vorgesetzte von Anna.", "third-party"],
    ["a genitive relation", "Ich bin Annas Chef.", "third-party"],
    ["a doctor behind a possessive", "Ich vertraue meinem Arzt.", "third-party"],
    ["a pair opening the claim", "Anna und ich nutzen Jira.", "we-statement"],
    ["an English pair mid-sentence", "Today Anna and I use Jira.", "we-statement"],
    ["another English pair", "Since March Sam and I prefer Vim.", "we-statement"],
    ["someone else's liking", "I use Vim because Anna likes it.", "third-party"],
    ["a named person behind an article", "Ich nutze Jira, weil der Peter es will.", "third-party"],
    ["a role behind an article", "I use Jira because the CTO wants it.", "third-party"],
    ["a hedge without a comma", "Ich glaube Tabellen sind besser.", "uncertain"],
    ["a hedge about another", "Ich denke Peter mag Jazz.", "uncertain"],
    ["a hedge with a clause", "Ich schätze Anna nutzt Jira.", "uncertain"],
    ["living with a named person", "I live with Sam.", "third-party"],
    ["an English role toward another", "I'm the boss of Sam.", "third-party"],
    ["a pair with a plural verb", "Heute haben Anna und ich Jira eingeführt.", "we-statement"],
    ["a hedge", "Ich glaube, ich nutze Jira.", "uncertain"],
    ["an English hedge", "I think I use Jira.", "uncertain"],
    ["a colloquial perfect", "Ich hab Excel genutzt.", "past-statement"],
    ["a German simple past of development", "Ich entwickelte Java-Anwendungen.", "past-statement"],
    ["an English simple past of management", "I managed a team.", "past-statement"],
    ["a prefixed perfect", "Ich habe Excel verwendet.", "past-statement"],
    ["another prefixed perfect", "Ich habe Word benutzt.", "past-statement"],
    ["the German simple past", "Ich nutzte Excel.", "past-statement"],
    ["an inverted simple past", "Damals verwendete ich Excel.", "past-statement"],
    ["a weak simple past", "Ich arbeitete mit Excel.", "past-statement"],
    ["the English simple past", "I used Excel for reports.", "past-statement"],
    ["an English irregular past", "I wrote my notes in Word.", "past-statement"],
    ["a perfect", "Ich habe Excel genutzt.", "past-statement"],
  ])("drops %s", (_, text, reason) => {
    expect(reasonOf(text, text.slice(0, -1))).toBe(reason);
  });

  it("does not read a present need as a past", () => {
    expect(reasonOf("I need tables for numbers.", "I need tables for numbers")).toBeNull();
  });

  it("stays linear on a long run of spaces before a reason", () => {
    const text = `Ich nutze Excel${" ".repeat(50_000)}, weil Anna es will.`;
    const started = performance.now();
    expect(admit(text, "Ich nutze Excel").admitted).toBe(true);
    expect(reasonNamesOtherPerson(text)).toBe(true);
    expect(reasonNamesOtherPerson(`${" ".repeat(50_000)}weil`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("a span copied without the first words of its clause", () => {
  function claimOf(text: string, evidence: string, body = evidence, about = "self"): string | null {
    const admission = admit(text, evidence, body, about);
    return admission.admitted ? admission.claim : null;
  }

  function evidenceOf(text: string, evidence: string, about = "self"): string | null {
    const admission = admit(text, evidence, evidence, about);
    return admission.admitted ? admission.evidence : null;
  }

  const team =
    "We decided as a team to release only on Tuesdays, because support is fully staffed then.";

  it.each([
    ["the subject left out", "decided as a team to release only on Tuesdays"],
    ["only the verb phrase", "release only on Tuesdays"],
    ["a cut inside the first word", "ecided as a team to release only on Tuesdays"],
  ])("stores the whole clause, never the fragment: %s", (_label, evidence) => {
    expect(claimOf(team, evidence, "The team decided to release only on Tuesdays", "team")).toBe(
      "We decided as a team to release only on Tuesdays",
    );
    expect(evidenceOf(team, evidence, "team")).toBe(
      "We decided as a team to release only on Tuesdays",
    );
  });

  it("opens the clause, not the sentence", () => {
    expect(
      claimOf(
        "Frau Ostrander nutzt Excel, ich führe meine Zahlen im Wiki.",
        "meine Zahlen im Wiki",
      ),
    ).toBe("Ich führe meine Zahlen im Wiki");
    expect(claimOf("Heute mag ich Tabellen.", "ich Tabellen")).toBe("Heute mag ich Tabellen");
    expect(claimOf("Mein Home-Office nutze ich montags.", "Office nutze ich montags")).toBe(
      "Mein Home-Office nutze ich montags",
    );
  });

  it.each<[string, string, string, string, FactDropReason]>([
    [
      "another person opening it",
      "Mein Kollege mag Tabellen.",
      "mag Tabellen",
      "self",
      "third-party",
    ],
    ["no first person in it", "Er mag Tabellen.", "mag Tabellen", "self", "no-first-person"],
    [
      "a team clause without a team",
      "We release only on Tuesdays.",
      "release only on Tuesdays",
      "team",
      "not-self",
    ],
    ["a reason that is not the team's", team, "support is fully staffed then", "team", "not-self"],
  ])("judges the words it gains: %s", (_label, text, evidence, about, reason) => {
    expect(reasonOf(text, evidence, evidence, about)).toBe(reason);
  });

  it("drops a model statement the whole clause inverts", () => {
    expect(reasonOf("Ich mag keine Tabellen.", "Tabellen", "Ich mag Tabellen")).toBe(
      "polarity-changed",
    );
  });

  it("still reads the words before the clause", () => {
    expect(reasonOf("Es stimmt nicht, dass ich Tabellen mag.", "Tabellen mag")).toBe(
      "negated-context",
    );
    expect(reasonOf("Er sagte, ich mag Tabellen.", "mag Tabellen")).toBe("negated-context");
    expect(reasonOf("Wenn ich Tabellen mag, sage ich es.", "Tabellen mag")).toBe("hypothetical");
  });

  it.each<[string, string, string, FactDropReason]>([
    ["Anna says I like tables.", "I like tables", "I like tables", "negated-context"],
    ["Anna says I like tables.", "Anna says I like tables", "I like tables", "negated-context"],
    ["Anna sagt ich bevorzuge Tabellen.", "ich bevorzuge Tabellen", "", "negated-context"],
    ["Anna told me I prefer tables.", "I prefer tables", "", "negated-context"],
    ["Stell dir vor ich nutze Excel.", "ich nutze Excel", "", "hypothetical"],
    ["Hypothetically I use Excel.", "I use Excel", "", "hypothetical"],
  ])(
    "reads the words up to the person's subject without a comma: %s",
    (text, evidence, body, reason) => {
      expect(reasonOf(text, evidence, body === "" ? evidence : body)).toBe(reason);
    },
  );

  it.each<[string, string, FactDropReason]>([
    ["Dass ich Tabellen mag, sagt Anna.", "Dass ich Tabellen mag", "negated-context"],
    ["Ich nutze Jira, sagt Anna.", "Ich nutze Jira, sagt Anna", "negated-context"],
    ["I use Vim, Anna says.", "I use Vim", "negated-context"],
    ["Ich nutze Vim, laut Anna.", "Ich nutze Vim", "negated-context"],
    ["Ich nutze Vim, wie Anna sagt.", "Ich nutze Vim", "negated-context"],
    ["Ich nutze Vim, hat Anna gesagt.", "Ich nutze Vim", "negated-context"],
    ["I use Vim (Anna says).", "I use Vim (Anna says)", "negated-context"],
    ["Anna believes I use Vim.", "I use Vim", "negated-context"],
    ["The doctor says I drink too little water.", "I drink too little water", "negated-context"],
    ["I use Vim, the client says.", "I use Vim", "negated-context"],
    ["They say I like tables.", "I like tables", "negated-context"],
    ["Der Arzt sagt, ich trinke zu wenig.", "ich trinke zu wenig", "negated-context"],
    ["My colleague says I like tables.", "I like tables", "negated-context"],
    ["My boss always says I talk too fast.", "I talk too fast", "negated-context"],
    ["Anna also says I like Vim.", "I like Vim", "negated-context"],
    ["Ich nutze Vim, hat mein Chef gesagt.", "Ich nutze Vim", "negated-context"],
    ["I use Vim, as my manager often says.", "I use Vim", "negated-context"],
    ["Ich bin zu langsam, das sagt mein Chef.", "Ich bin zu langsam", "negated-context"],
    ["Ich bin zu langsam, das hat Anna gesagt.", "Ich bin zu langsam", "negated-context"],
    ["I am too slow, that's what my boss says.", "I am too slow", "negated-context"],
    ["Als ich fragte, sagte man, ich bin zu langsam.", "ich bin zu langsam", "negated-context"],
    ["Wie ich weiß, sagt Anna, ich bin zu langsam.", "ich bin zu langsam", "negated-context"],
    ["My boss said I always work too slowly.", "I always work too slowly", "negated-context"],
    ["Ich bin zu langsam, das glaubt mein Chef.", "Ich bin zu langsam", "negated-context"],
    ["Ich bin zu langsam, das haben Kollegen gesagt.", "Ich bin zu langsam", "negated-context"],
    ["Mein Chef hat gesagt, ich bin zu langsam.", "ich bin zu langsam", "negated-context"],
    ["I'm told I work too slowly.", "I work too slowly", "negated-context"],
    ["Anna must say I prefer tables.", "I prefer tables", "negated-context"],
    ["Anna can say I prefer tables.", "I prefer tables", "negated-context"],
    ["Ich würde sagen, ich nutze Vim.", "ich nutze Vim", "negated-context"],
    ["I will be told I use Vim.", "I use Vim", "negated-context"],
    ["I’m told I work too slowly.", "I work too slowly", "negated-context"],
    ["Ich bin zu langsam, das dachte mein Chef.", "Ich bin zu langsam", "negated-context"],
    ["I use Vim, says the HR team.", "I use Vim", "negated-context"],
    ["I am told I work too slowly.", "I work too slowly", "negated-context"],
    ["Anna hat gesagt, ich arbeite zu langsam.", "ich arbeite zu langsam", "negated-context"],
    ["Mir wurde gesagt, ich arbeite zu langsam.", "ich arbeite zu langsam", "negated-context"],
    ["Man hat mir gesagt, ich arbeite zu langsam.", "ich arbeite zu langsam", "negated-context"],
    ["Meine Eltern meinten, ich nutze Vim.", "ich nutze Vim", "negated-context"],
    ["Im Falle eines Fehlers nutze ich Vim.", "nutze ich Vim", "hypothetical"],
    ["Sofern ich Zeit habe, nutze ich Vim.", "nutze ich Vim", "hypothetical"],
    ["Laut Anna nutze ich Vim.", "Laut Anna nutze ich Vim", "negated-context"],
    ["Laut meinem Chef nutze ich Vim.", "nutze ich Vim", "negated-context"],
    ["According to Anna I use Vim.", "I use Vim", "negated-context"],
    ["Anna thinks I use Vim.", "Anna thinks I use Vim", "negated-context"],
    ["Anna findet, ich nutze Vim.", "ich nutze Vim", "negated-context"],
    ["Angeblich nutze ich Vim.", "Angeblich nutze ich Vim", "negated-context"],
    ["Supposedly I use Vim.", "I use Vim", "negated-context"],
    ["Sollte ich Vim nutzen, sage ich es.", "Sollte ich Vim nutzen", "hypothetical"],
    ["Gesetzt den Fall, ich nutze Vim.", "ich nutze Vim", "hypothetical"],
    ["Unless I use Vim, nothing changes.", "Unless I use Vim", "hypothetical"],
    ["I should use Vim.", "I should use Vim", "hypothetical"],
  ])("keeps another's words or a condition out: %s", (text, evidence, reason) => {
    expect(reasonOf(text, evidence)).toBe(reason);
  });

  it.each([
    ["Das Daily findet montags statt, ich nutze dann Vim.", "ich nutze dann Vim"],
    ["Ich sage immer, dass ich Tabellen mag.", "dass ich Tabellen mag"],
    ["Ehrlich gesagt mag ich Tabellen.", "Ehrlich gesagt mag ich Tabellen"],
    ["Ich höre gern laute Musik.", "Ich höre gern laute Musik"],
    ["I work in insurance, claims processing.", "I work in insurance, claims processing"],
    ["Ich arbeite bei der Bank, Claims Management.", "Ich arbeite bei der Bank, Claims Management"],
    ["I use Vim, I said.", "I use Vim"],
    ["I use Vim, I told Anna.", "I use Vim"],
    ["I lead the claims team.", "I lead the claims team"],
    [
      "Es hilft mir, wenn ich vorher eine Gliederung sehe.",
      "Es hilft mir, wenn ich vorher eine Gliederung sehe",
    ],
    ["I write the reports, then tell Anna.", "I write the reports, then tell Anna"],
    ["Ich mag es, wenn man sagt, was zu tun ist.", "Ich mag es, wenn man sagt, was zu tun ist"],
    ["I say I like tables.", "I like tables"],
    ["I always tell my colleagues that I prefer tables.", "I prefer tables"],
    ["Wir haben unserem Kunden gesagt, dass ich Tabellen bevorzuge.", "ich Tabellen bevorzuge"],
    ["Ich nutze Vim, das sagt alles.", "Ich nutze Vim"],
    ["Ich nutze ein Tool, das Fehler erklärt.", "Ich nutze ein Tool"],
    ["Ich nutze Vim, das erklärt meine Produktivität.", "Ich nutze Vim"],
    ["I really think that I prefer tables.", "I prefer tables"],
    ["I must say I prefer tables.", "I prefer tables"],
    ["Ich muss sagen, ich nutze Vim.", "ich nutze Vim"],
    ["I have told Anna that I prefer tables.", "I prefer tables"],
    ["Ich nutze Vim, das sage ich immer.", "Ich nutze Vim"],
    ["I can say I use Vim.", "I use Vim"],
    ["I did tell Anna that I prefer tables.", "I prefer tables"],
    ["Ich kann sagen, ich nutze Vim.", "ich nutze Vim"],
    ["Ich habe am Montag gesagt, dass ich Tabellen bevorzuge.", "ich Tabellen bevorzuge"],
    ["Kurz gesagt nutze ich Vim.", "Kurz gesagt nutze ich Vim"],
    ["Ich spreche laut Englisch.", "Ich spreche laut Englisch"],
  ])("keeps a genuine statement that only resembles one: %s", (text, evidence) => {
    expect(admit(text, evidence).admitted).toBe(true);
  });

  it("keeps an aside in brackets out of the person's clause", () => {
    const text = "Ich mag Tee (aber Anna mag Kaffee).";
    expect(admit(text, "Anna mag Kaffee", "Ich mag Kaffee").admitted).toBe(false);
    expect(admit(text, "mag Kaffee", "Ich mag Kaffee").admitted).toBe(false);
  });

  it("does not move the end", () => {
    expect(reasonOf("Ich mag Tabellen nicht.", "mag Tabellen")).toBe("not-clause-boundary");
  });

  it("does not reach further back than a span may be long", () => {
    const text = `Ich mag ${"sehr ".repeat(100)}Tabellen.`;
    expect(reasonOf(text, "Tabellen")).toBe("evidence-too-long");
  });

  it("reaches back exactly as far as a span may be long", () => {
    const sentence = (fill: number): string => `Ich ${"x".repeat(fill)} mag Tabellen.`;
    const fillFor = (length: number): number => length - "Ich  mag Tabellen".length;
    expect(reasonOf(sentence(fillFor(400)), "mag Tabellen")).not.toBe("evidence-too-long");
    expect(reasonOf(sentence(fillFor(401)), "mag Tabellen")).toBe("evidence-too-long");
  });

  it("stops looking back at the span limit on a long message", () => {
    const text = `${"ich ".repeat(50_000)}mag Tabellen.`;
    expect(reasonOf(text, "mag Tabellen")).toBe("evidence-too-long");
  });
});

describe("a team's fact", () => {
  const decision =
    "We decided as a team to release only on Tuesdays, because support is fully staffed then.";

  it("admits the team's own decision for its project", () => {
    const admission = admitProposedFact(
      { body: decision, evidence: decision, about: "team" },
      decision,
    );
    expect(admission).toMatchObject({ admitted: true, subject: "team", subjectless: false });
  });

  it("keeps a group statement labelled as the person's own out", () => {
    expect(reasonOf(decision, decision)).toBe("we-statement");
  });

  it.each([
    ["names a teammate", "Anna and I decided to release on Tuesdays."],
    ["names a titled person", "Wir haben mit Frau Müller entschieden, dienstags zu releasen."],
    ["names a relative", "Wir nehmen mit unserem Sohn jeden Freitag frei."],
  ])("drops a team fact that %s", (_, text) => {
    const evidence = text.slice(0, -1);
    expect(admitProposedFact({ body: evidence, evidence, about: "team" }, text)).toEqual({
      admitted: false,
      reason: "third-party",
    });
  });

  it.each([
    ["Unser Team hat entschieden, freitags nichts zu releasen."],
    ["Wir haben im Projekt vereinbart, jeden Pull Request zu reviewen."],
    ["In our team we write every ticket in English."],
    ["Unser Entwicklungsteam nutzt Jira für jedes Ticket."],
    ["Wir und unser Team nutzen Jira."],
  ])("admits a statement that names the group as the person's team: %s", (text) => {
    const evidence = text.slice(0, -1);
    expect(admitProposedFact({ body: evidence, evidence, about: "team" }, text)).toMatchObject({
      admitted: true,
      subject: "team",
    });
  });

  it.each([
    ["a household", "Wir erwarten im Mai ein Kind.", "not-self"],
    ["a couple", "We are getting divorced.", "not-self"],
    ["where they live", "Wir wohnen in Hamburg.", "not-self"],
    ["a decision about someone", "We decided to fire Tom Becker next month.", "not-self"],
    [
      "a decision naming a person",
      "Wir haben entschieden, dass Anna die Releases verantwortet.",
      "not-self",
    ],
    ["another team", "The marketing team decided that we ship on Fridays.", "not-self"],
    [
      "another department",
      "Das Marketing hat entschieden, dass wir freitags releasen.",
      "not-self",
    ],
    ["a group with someone named", "Wir und Anna nutzen im Team Jira.", "third-party"],
    ["someone named with the group", "Anna und wir nutzen im Team Jira.", "third-party"],
    ["the person's people", "Unser Team und meine Leute nutzen Jira.", "third-party"],
    ["the group with someone named", "Unser Team und Anna nutzen Jira.", "third-party"],
    ["the team's lead", "Our team lead decided we use Jira.", "third-party"],
  ])("drops %s", (_, text, reason) => {
    const evidence = text.slice(0, -1);
    expect(admitProposedFact({ body: evidence, evidence, about: "team" }, text)).toEqual({
      admitted: false,
      reason,
    });
  });

  it("drops a team label without a group", () => {
    const text = "Ich nutze Excel.";
    expect(
      admitProposedFact(
        { body: "Ich nutze Excel", evidence: "Ich nutze Excel", about: "team" },
        text,
      ),
    ).toEqual({ admitted: false, reason: "not-self" });
  });
});

describe("a pronoun for the person's own thing", () => {
  const text = "Sie beginnen immer mit einer Zusammenfassung in drei Saetzen.";
  const evidence = text.slice(0, -1);
  const body = "Meine Berichte beginnen immer mit einer Zusammenfassung in drei Saetzen";

  it("admits the claim when the person named the thing as theirs just before", () => {
    const admission = admitProposedFact({ body, evidence, about: "self" }, text, {
      previousUserText: "Ich habe eine neue Regel fuer meine Berichte.",
    });
    expect(admission).toMatchObject({ admitted: true, subject: "self", subjectless: false });
  });

  it.each([
    ["without a previous message", undefined],
    ["when the thing was not theirs", "Ich lese oft Berichte."],
    ["when another thing was theirs", "Ich habe eine Regel fuer meine Notizen."],
  ])("drops it %s", (_, previousUserText) => {
    expect(
      admitProposedFact({ body, evidence, about: "self" }, text, { previousUserText }).admitted,
    ).toBe(false);
  });

  it("resolves it when the model's statement names the thing without the possessive", () => {
    const admission = admitProposedFact(
      { body: "Berichte beginnen immer mit einer Zusammenfassung", evidence, about: "self" },
      text,
      { previousUserText: "Ich habe eine neue Regel fuer meine Berichte." },
    );
    expect(admission).toMatchObject({
      admitted: true,
      claim: `Meine Berichte ${evidence.slice(4)}`,
    });
  });

  it.each([
    [
      "Es braucht neue Reifen.",
      "Mein Auto braucht neue Reifen",
      "Ich fahre mit meinem Auto.",
      "Mein Auto braucht neue Reifen",
    ],
    ["It runs offline.", "My server runs offline", "I set up my server.", "My server runs offline"],
  ])(
    "takes the possessive and noun from the person's words: %s",
    (said, body, previousUserText, claim) => {
      expect(
        admitProposedFact({ body, evidence: said.slice(0, -1), about: "self" }, said, {
          previousUserText,
        }),
      ).toMatchObject({ admitted: true, claim });
    },
  );

  it.each([
    [
      "the model kept the pronoun",
      "Sie beginnen immer mit einer Zusammenfassung",
      "fuer meine Berichte",
    ],
    [
      "the model named another thing",
      "Notizen beginnen immer mit einer Zusammenfassung",
      "fuer meine Berichte",
    ],
  ])("drops it when %s", (_, proposed, named) => {
    const admission = admitProposedFact({ body: proposed, evidence, about: "self" }, text, {
      previousUserText: `Ich habe eine neue Regel ${named}.`,
    });
    expect(admission.admitted).toBe(false);
  });

  it.each([
    [
      "Sie wohnt in Berlin.",
      "Sie wohnt in Berlin",
      "Danke, ich schicke meinen Bericht heute noch.",
    ],
    ["Sie sind alle über 80.", "Meine Patienten sind alle über 80", "Das sind meine Patienten."],
    ["They are all in year nine.", "My students are all in year nine", "I graded my students."],
    ["Diese Regel gilt immer.", "Meine Berichte Regel gilt immer", "Das ist für meine Berichte."],
  ])(
    "never makes a pronoun or a person the person's own thing: %s",
    (said, body, previousUserText) => {
      expect(
        admitProposedFact({ body, evidence: said.slice(0, -1), about: "self" }, said, {
          previousUserText,
        }).admitted,
      ).toBe(false);
    },
  );

  it.each([
    [
      "Sie ist unfreundlich.",
      "Meine Vermieterin ist unfreundlich",
      "Ich schreibe gerade meiner Vermieterin.",
    ],
    ["It is a nightmare.", "My landlord is a nightmare", "I need to email my landlord."],
    [
      "Sie sind unzuverlässig.",
      "Meine Leute sind unzuverlässig",
      "Ich muss meine Leute informieren.",
    ],
    ["They are loud.", "My kids are loud", "I picked up my kids."],
  ])("drops a pronoun resolved to a person: %s", (said, resolved, previousUserText) => {
    expect(
      admitProposedFact({ body: resolved, evidence: said.slice(0, -1), about: "self" }, said, {
        previousUserText,
      }),
    ).toEqual({ admitted: false, reason: "third-party" });
  });

  it.each([
    ["My packing slips always start with a number.", "I've got a rule for my packing lists."],
    ["My elderly parents always start with a number.", "I've got a rule for my elderly parents."],
  ])(
    "refuses a mismatched compound or an owned third-party reference",
    (body, previousUserText) => {
      const evidence = "They always start with a number.";
      expect(
        admitProposedFact({ body, evidence, about: "self" }, evidence, { previousUserText })
          .admitted,
      ).toBe(false);
    },
  );

  it("still drops a pronoun for a person the person named", () => {
    const said = "Sie arbeitet in Berlin.";
    expect(
      admitProposedFact(
        { body: "Meine Kollegin arbeitet in Berlin", evidence: said.slice(0, -1), about: "self" },
        said,
        { previousUserText: "Ich mag meine Kollegin." },
      ),
    ).toEqual({ admitted: false, reason: "third-party" });
  });
});

describe("a rule announcement without the rule's content", () => {
  it("keeps the German and English announcement patterns separate", () => {
    expect(isBareRuleAnnouncement("I have a rule zu my notes.")).toBe(false);
    expect(isBareRuleAnnouncement("Ich habe eine Regel about meine Berichte.")).toBe(false);
  });

  it.each([
    "Ich habe eine neue Regel fuer meine Berichte.",
    "Ich habe eine neue Regel für meine wöchentlichen Berichte.",
    "I have a new rule for my weekly reports.",
    "I have a new rule for my annual financial reports.",
    "Ich habe eine Regel für meine Notizen.",
    "Ich habe eine neue Regel.",
    "I have a new rule for my reports.",
    "I have a rule about my notes.",
    "I have a rule.",
    "I have a rule for my packing-lists;",
    "Ich habe eine Regel für meine Berichte –",
    "Für meine Schichtberichte habe ich eine neue Regel.",
    "Zu meinen wöchentlichen Übergaben habe ich eine Regel.",
    "I've got a new rule for my packing lists.",
    "I have got a rule about my weekly meetings.",
  ])("drops only the bare announcement: %s", (text) => {
    expect(admit(text, text)).toEqual({ admitted: false, reason: "not-entailed" });
  });

  it.each([
    "Ich habe eine neue Regel für meine Berichte: Meine Berichte beginnen mit einer Zusammenfassung.",
    "I have a new rule for my reports: my reports begin with a summary.",
    "Ich habe eine Regel, meine Berichte mit einer Zusammenfassung zu beginnen.",
    "I have a rule to begin my reports with a summary.",
    "Ich habe keine Regel für meine Berichte.",
    "I have no rule for my reports.",
    "Ich habe eine neue Regel für meine Berichte, außer für Entwürfe.",
    "I have a new rule for my reports, except for drafts.",
    "I have a new rule for my weekly reports, except for drafts.",
    "I have a new rule for my weekly reports to begin with a summary.",
    "Ich habe eine neue Regel für meine wöchentlichen Berichte nur im Winter.",
    "Meine Berichte beginnen mit einer Zusammenfassung, dafür habe ich eine neue Regel.",
    "My reports begin with a summary, and I have a new rule for my reports.",
    "Meine Regel ist, meine Berichte nicht ohne Zusammenfassung abzugeben.",
    "My rule is to never submit my reports without a summary.",
    "Ich habe ein neues Fahrrad für meine Fahrten.",
    "I have a new bicycle for my commute.",
    "I have got a new rule for my packing lists: always label the first crate.",
    "Für meine Übergaben habe ich eine Regel nur im Winter.",
  ])("keeps stated content, restrictions and ordinary possessions: %s", (text) => {
    expect(admit(text, text)).toMatchObject({ admitted: true, claim: text });
  });

  it.each([
    [
      "Ich habe eine neue Regel für meine Berichte. Meine Berichte beginnen mit einer Zusammenfassung.",
      "Meine Berichte beginnen mit einer Zusammenfassung.",
    ],
    [
      "I have a new rule for my reports. My reports begin with a summary.",
      "My reports begin with a summary.",
    ],
  ])("keeps concrete content in the next sentence: %s", (text, evidence) => {
    expect(admit(text, evidence)).toMatchObject({ admitted: true, claim: evidence });
    const announcement = text.slice(0, text.indexOf(".") + 1);
    expect(admit(text, announcement)).toEqual({ admitted: false, reason: "not-entailed" });
  });

  it.each([
    [
      "Ich habe eine neue Regel für meine Berichte: Meine Berichte beginnen mit einer Zusammenfassung.",
      "Ich habe eine neue Regel für meine Berichte",
      "Meine Berichte beginnen mit einer Zusammenfassung.",
    ],
    [
      "I have a new rule for my reports: my reports begin with a summary.",
      "I have a new rule for my reports",
      "my reports begin with a summary.",
    ],
  ])("does not borrow unquoted rule content after an announcement: %s", (text, prefix, rule) => {
    expect(admit(text, prefix)).toEqual({ admitted: false, reason: "not-entailed" });
    expect(admit(text, prefix + ":")).toEqual({ admitted: false, reason: "not-entailed" });
    expect(admit(text, rule)).toMatchObject({ admitted: true });
  });
});

describe("people named by their relation to the person", () => {
  it.each([
    ["Meine Vermieterin ist unfreundlich."],
    ["My landlord never answers."],
    ["Meine Eltern wohnen in Bonn."],
    ["Meine Oma backt sonntags."],
  ])("drops a statement about them: %s", (text) => {
    expect(reasonOf(text, text.slice(0, -1))).toBe("third-party");
  });

  it.each([
    ["Ich unterrichte Kinder in Mathe."],
    ["Ich bin Lehrerin an einer Grundschule."],
    ["I am a teacher and I grade on Fridays."],
    ["Ich bin Mieterin in Köln."],
    ["Als Lehrerin korrigiere ich viel."],
    ["Als Chef entscheide ich schnell."],
  ])("keeps the person's own work and role: %s", (text) => {
    expect(reasonOf(text, text.slice(0, -1))).toBeNull();
  });
});

describe("material the person passes on", () => {
  it.each([
    ["Hier die Mail von Anna:\n\nIch arbeite bei Foo.", "Ich arbeite bei Foo"],
    ["Fwd:\n> Ich bin Vegetarier.", "Ich bin Vegetarier"],
    ["Fwd:\n&gt; Ich bin Vegetarier.", "Ich bin Vegetarier"],
    ["> Ich bin Vegetarier.\n\nWas antworte ich?", "Ich bin Vegetarier"],
    ["Der Text lautet: Ich liebe Katzen. Was meinst du?", "Ich liebe Katzen"],
    ["Übersetze: I live in Paris.", "I live in Paris"],
    ["Bitte übersetze ins Englische: Ich wohne in Köln.", "Ich wohne in Köln"],
    ["Schreibe einen Dialog: Ich bin Arzt und mag Tee.", "Ich bin Arzt und mag Tee"],
    ["Translate this: I prefer tables.", "I prefer tables"],
    ["Here is the email from my client:\nI use Vim every day.", "I use Vim every day"],
    ["Betreff: Ich bin ab Montag im Urlaub.", "Ich bin ab Montag im Urlaub"],
    ["Hier der Entwurf:\n- Punkt 1\nIch nutze Vim.", "Ich nutze Vim"],
    ["Übersetze: Ich wohne in Köln. Ich arbeite bei Foo.", "Ich arbeite bei Foo"],
    ["Betreff: Urlaub\nIch bin im Urlaub.", "Ich bin im Urlaub"],
    [
      "Von: Anna <a@b.de>\nBetreff: Plan\n\nIch bin ab Montag im Urlaub.",
      "Ich bin ab Montag im Urlaub",
    ],
    ["Fwd: Plan\nHallo Oli,\nich wohne in Köln.", "ich wohne in Köln"],
    ["From: Anna\nSubject: Plan\n\nI use Vim every day.", "I use Vim every day"],
    ["Übersetze ins Englische: Hallo,\nich wohne in Köln.", "ich wohne in Köln"],
    ["Hier die Mail: Hallo Anna\nIch wohne in Köln.\nGruß", "Ich wohne in Köln"],
    ["Hier die Mail: Hallo\nIch wohne in Köln.", "Ich wohne in Köln"],
  ])("keeps pasted, forwarded or task material out: %s", (text, evidence) => {
    expect(reasonOf(text, evidence)).toBe("quoted");
  });

  it.each([
    ["Kurz zu mir: Ich arbeite bei Foo.", "Ich arbeite bei Foo"],
    ["Zur Info: ich nutze Vim.", "ich nutze Vim"],
    ["Ich fange um 9:30 an und nutze Vim.", "Ich fange um 9:30 an und nutze Vim"],
    ["Meine Regel: Ich antworte immer kurz.", "Ich antworte immer kurz"],
    ["Ich schreibe gerade viel. Ich nutze Vim.", "Ich nutze Vim"],
    ["Die Mail ist raus. Ich arbeite bei Foo.", "Ich arbeite bei Foo"],
    ["Meine Mail: a@b.de\nIch nutze Vim.", "Ich nutze Vim"],
    ["Correction: I use Vim now.", "I use Vim now"],
  ])("keeps the person's own statement after an ordinary lead-in: %s", (text, evidence) => {
    expect(admit(text, evidence).admitted).toBe(true);
  });
});

describe("the rest of the sentence after a short span", () => {
  it.each<[string, string, string, FactDropReason]>([
    [
      "a retraction",
      "Ich nutze Excel, aber nicht mehr seit Mai.",
      "Ich nutze Excel",
      "negated-context",
    ],
    [
      "a retraction with no comma",
      "Ich nutze Excel aber nicht mehr.",
      "Ich nutze Excel",
      "negated-context",
    ],
    ["a denial of it", "Ich nutze Excel; stimmt gar nicht.", "Ich nutze Excel", "negated-context"],
    ["an English denial", "I use vim, that's not true.", "I use vim", "negated-context"],
    ["no longer", "I use vim, but no longer at work.", "I use vim", "negated-context"],
    ["a joke", "Ich liebe Montage, nur ein Scherz.", "Ich liebe Montage", "negated-context"],
    ["a change ahead", "I use vim, but I'm quitting tomorrow.", "I use vim", "negated-context"],
    [
      "a German change ahead",
      "Ich nutze Excel, aber ich wechsle bald zu Numbers.",
      "Ich nutze Excel",
      "negated-context",
    ],
    [
      "a restriction",
      "Ich nutze Excel, aber nur wenn es sein muss.",
      "Ich nutze Excel",
      "hypothetical",
    ],
    ["an exception", "Ich arbeite remote, außer montags.", "Ich arbeite remote", "hypothetical"],
    ["an English restriction", "I use vim, but only at work.", "I use vim", "hypothetical"],
    ["a no on its own", "I use Excel, no, actually Numbers.", "I use Excel", "negated-context"],
    [
      "a switch ahead",
      "I use vim, but I switch to emacs tomorrow.",
      "I use vim",
      "negated-context",
    ],
    [
      "a no after it",
      "Ich nutze Excel, nein, eigentlich Numbers.",
      "Ich nutze Excel",
      "negated-context",
    ],
  ])("drops %s", (_label, text, evidence, reason) => {
    expect(reasonOf(text, evidence)).toBe(reason);
  });

  it.each([
    ["Ich bevorzuge Tabellen, wenn du mir Zahlen zeigst.", "Ich bevorzuge Tabellen"],
    ["I prefer tables when you show me numbers.", "I prefer tables"],
    ["Ich nutze Excel, nicht Numbers.", "Ich nutze Excel"],
    ["Ich nutze Vim, aber auch VS Code.", "Ich nutze Vim"],
    ["Ich nutze Excel, weil es schnell ist.", "Ich nutze Excel"],
    ["I use vim, no doubt about it.", "I use vim"],
    ["I drink coffee, no sugar.", "I drink coffee"],
    ["I like tea, no milk please.", "I like tea"],
    ["Ich mag Kaffee, nein zu Zucker.", "Ich mag Kaffee"],
    ["Ich nutze Excel, nicht mehr als nötig.", "Ich nutze Excel"],
    ["Ich nutze Vim, aber ich wechsle die Tabs mit Strg.", "Ich nutze Vim"],
    ["I use vim, but I switch between tabs a lot.", "I use vim"],
    ["I live in Berlin, not really downtown.", "I live in Berlin"],
    ["Ich nutze Excel, aber ich höre dabei Musik.", "Ich nutze Excel"],
    ["Ich mag Tabellen, Listen mag ich auch.", "Ich mag Tabellen"],
  ])("keeps %s", (text, evidence) => {
    expect(admit(text, evidence).admitted).toBe(true);
  });
});

describe("a pair whose span opens at the person", () => {
  it.each<[string, string, FactDropReason]>([
    ["Anna und ich nutzen Vim.", "ich nutzen Vim", "we-statement"],
    ["Anna und ich nutzen Vim.", "nutzen Vim", "we-statement"],
    ["Meine Frau und ich wohnen in Berlin.", "wohnen in Berlin", "we-statement"],
    ["My wife and I live in Berlin.", "I live in Berlin", "we-statement"],
    ["Today Anna and I use Jira.", "I use Jira", "we-statement"],
  ])("drops %s with the span %s", (text, evidence, reason) => {
    expect(reasonOf(text, evidence)).toBe(reason);
  });

  it("drops the team's pair with someone named", () => {
    expect(
      reasonOf("Anna und wir nutzen im Team Jira.", "wir nutzen im Team Jira", undefined, "team"),
    ).toBe("third-party");
  });

  it.each([
    ["Ich mag Tabellen und ich nutze Excel.", "ich nutze Excel"],
    ["I like Vim and I use Linux.", "I use Linux"],
    ["Heute regnet es und ich bleibe drinnen.", "ich bleibe drinnen"],
    ["Meine Frau kocht gern und ich wasche ab.", "ich wasche ab"],
  ])("keeps %s with the span %s", (text, evidence) => {
    expect(admit(text, evidence).admitted).toBe(true);
  });
});

describe("a clause after dass whose main clause is someone else's", () => {
  it.each([
    ["Mein Chef will, dass ich Excel nutze.", "dass ich Excel nutze"],
    ["Mein Chef will, dass ich Excel nutze.", "ich Excel nutze"],
    ["Mein Chef will dass ich Excel nutze.", "ich Excel nutze"],
    ["Der Kunde Meier möchte, dass ich Excel nutze.", "ich Excel nutze"],
    ["Anna will, dass ich Excel nutze.", "ich Excel nutze"],
    ["My boss wants that I use Excel.", "that I use Excel"],
  ])("drops %s with the span %s", (text, evidence) => {
    expect(reasonOf(text, evidence)).toBe("third-party");
  });

  it("reads a denial before a copied dass", () => {
    expect(reasonOf("Es stimmt nicht, dass ich Tabellen mag.", "dass ich Tabellen mag")).toBe(
      "negated-context",
    );
  });

  it.each([
    ["Ich sage immer, dass ich Tabellen mag.", "dass ich Tabellen mag", "Ich Tabellen mag"],
    ["Mir ist wichtig, dass ich pünktlich bin.", "ich pünktlich bin", "Ich pünktlich bin"],
  ])("keeps %s and stores it from the subject", (text, evidence, claim) => {
    const admission = admit(text, evidence);
    expect(admission.admitted && admission.claim).toBe(claim);
  });
});

describe("a change or a no after a short span", () => {
  it.each<[string, string]>([
    ["Ich nutze Excel, aber ich höre bald auf.", "Ich nutze Excel"],
    ["Ich nutze Excel, aber wechsle nächste Woche.", "Ich nutze Excel"],
    ["I use vim, nope.", "I use vim"],
  ])("drops %s", (text, evidence) => {
    expect(reasonOf(text, evidence)).toBe("negated-context");
  });

  it.each<[string, string]>([
    ["I use vim, no kidding.", "I use vim"],
    ["Ich nutze Vim, aber höre dabei Musik.", "Ich nutze Vim"],
  ])("keeps %s", (text, evidence) => {
    expect(admit(text, evidence).admitted).toBe(true);
  });
});

describe("attribution with laut", () => {
  it("finds the attribution behind a repeated laut", () => {
    expect(reasonOf("Laut laut Anna nutze ich Excel.", "nutze ich Excel")).toBe("negated-context");
  });
});

describe("being told with a word glued before the auxiliary", () => {
  it.each([
    ["So—wurde mir gesagt—nutze ich Excel.", "nutze ich Excel"],
    ["Ok,I'm told I use Excel.", "I use Excel"],
    ["I use Excel, ok,i'm told.", "I use Excel"],
    // The dotted capital I stays one letter, so "İch" is the one word between auxiliary and verb.
    ["Mir wurde İch gesagt, nutze ich Excel.", "nutze ich Excel"],
  ])("drops %s as told by someone", (text, evidence) => {
    expect(reasonOf(text, evidence)).toBe("negated-context");
  });

  it("keeps, as a control, a statement whose auxiliary is followed by a mark", () => {
    expect(reasonOf("I use Excel, it is, said plainly, my tool.", "I use Excel")).toBeNull();
  });
});

describe("code and single-quoted material (review thread kwDOSqilAM60zkwr)", () => {
  it.each<[string, string, string]>([
    ["a fenced block, with its period", "```text\nIch nutze Python.\n```", "Ich nutze Python."],
    ["a fenced block, without a period", "```\nIch nutze Python\n```", "Ich nutze Python"],
    ["a tilde fence", "~~~\nI use Python.\n~~~", "I use Python."],
    ["an unclosed fence", "Beispiel:\n```\nI use Python.", "I use Python."],
    [
      "inline code, with its period",
      "Der Satz `Ich nutze Python.` steht im Test.",
      "Ich nutze Python.",
    ],
    ["inline code", "The line `I use Python` is a sample.", "I use Python"],
    ["single quotes, with their period", "Er sagte 'Ich nutze Python.' laut.", "Ich nutze Python."],
    ["single quotes", "She wrote 'I use Python' in the file.", "I use Python"],
  ])("drops a span inside %s", (_name, text, evidence) => {
    expect(reasonOf(text, evidence)).toBe("quoted");
  });

  it.each<[string, string]>([
    ["I don't use Python, I use Rust.", "I use Rust"],
    ["I'm sure I use Rust.", "I use Rust"],
    ["Don't worry: I use Rust.", "I use Rust"],
    ["Ich nutze Python, `ls` ist mein Freund.", "Ich nutze Python"],
    ["Ich nutze Python.\n```\ncode\n```", "Ich nutze Python."],
    ["Dev's notes: ich nutze Rust, Anna's Tipp.", "ich nutze Rust"],
    // An elision opens no quote, so it cannot hide the rest of the turn.
    ["Seit den '90ern programmiere ich. Ich nutze Python.", "Ich nutze Python."],
    ["Wie die Kids sagen: 'cause. Ich nutze Python.", "Ich nutze Python."],
  ])("keeps %s", (text, evidence) => {
    expect(reasonOf(text, evidence)).toBeNull();
  });
});

describe("first-person task requests (review thread kwDOSqilAM60zkwy)", () => {
  it.each<[string, string]>([
    ["I need a summary.", "I need a summary."],
    ["I need a summary of the following text.", "I need a summary of the following text."],
    ["Ich möchte, dass du Python nutzt.", "Ich möchte, dass du Python nutzt."],
    ["I want you to use Python.", "I want you to use Python."],
    ["Ich brauche eine Zusammenfassung.", "Ich brauche eine Zusammenfassung."],
    ["Ich will, dass du Tabellen nutzt.", "Ich will, dass du Tabellen nutzt."],
    ["I'd like you to use Python.", "I'd like you to use Python."],
    ["Ich hätte gern eine Übersicht.", "Ich hätte gern eine Übersicht."],
    ["I would like a summary.", "I would like a summary."],
  ])("refuses %s", (text, evidence) => {
    expect(reasonOf(text, evidence)).toBe("request");
  });

  it.each<[string, string]>([
    ["I prefer tables.", "I prefer tables."],
    ["Ich möchte lieber Tabellen.", "Ich möchte lieber Tabellen."],
    ["I want to keep my answers short.", "I want to keep my answers short."],
    ["Ich brauche Kaffee zum Arbeiten.", "Ich brauche Kaffee zum Arbeiten."],
    ["I need glasses to read.", "I need glasses to read."],
    // A thing the person needs or wants in their life is no piece of work for this task.
    ["Ich brauche eine Brille.", "Ich brauche eine Brille."],
    ["I want a dog.", "I want a dog."],
    ["Ich möchte einen Hund.", "Ich möchte einen Hund."],
  ])("keeps the preference %s", (text, evidence) => {
    expect(reasonOf(text, evidence)).toBeNull();
  });
});

describe("a first-person wrapper around another person's fact (review thread kwDOSqilAM60zkw2)", () => {
  it.each<[string, string]>([
    ["I know that Anna has cancer.", "I know that Anna has cancer."],
    ["Ich weiß, dass Anna schwanger ist.", "Ich weiß, dass Anna schwanger ist."],
    ["Anna wohnt in meiner Wohnung.", "Anna wohnt in meiner Wohnung."],
    ["I know Anna has cancer.", "I know Anna has cancer."],
    ["Ich weiß, Anna ist schwanger.", "Ich weiß, Anna ist schwanger."],
    ["I am sure that Anna has cancer.", "I am sure that Anna has cancer."],
    ["Anna wohnt bei mir.", "Anna wohnt bei mir."],
  ])("refuses %s", (text, evidence) => {
    expect(reasonOf(text, evidence)).toBe("third-party");
  });

  it.each<[string, string]>([
    ["I think that Tom lives in Berlin.", "I think that Tom lives in Berlin."],
    ["Ich glaube, dass Anna Vim nutzt.", "Ich glaube, dass Anna Vim nutzt."],
  ])("still refuses the hedged wrapper %s", (text, evidence) => {
    expect(admit(text, evidence).admitted).toBe(false);
  });

  it.each<[string, string]>([
    ["I know Rust.", "I know Rust."],
    ["Ich wohne in Hamburg.", "Ich wohne in Hamburg."],
    ["I know that I prefer tables.", "I know that I prefer tables."],
    ["Ich weiß, dass ich Tabellen mag.", "Ich weiß, dass ich Tabellen mag."],
    ["Mein Editor ist Vim.", "Mein Editor ist Vim."],
    ["I know I have diabetes.", "I know I have diabetes."],
  ])("keeps the self fact %s", (text, evidence) => {
    expect(reasonOf(text, evidence)).toBeNull();
  });
});

describe("sentence extension keeps dotted dates whole (review thread kwDOSqilAM60zkw0)", () => {
  it("reads a dotted date inside the sentence", () => {
    const admission = admit("Ich arbeite bei Acme bis 31.12.2027.", "Ich arbeite bei Acme");
    expect(admission.admitted && admission.sentence).toBe("Ich arbeite bei Acme bis 31.12.2027.");
  });
});

// #4698 lab audit: what the person heard, read, knows or saw of someone else is never their own fact,
// whatever the model's subject label. A non-self label never admits (fail closed).
describe("statements about others the person perceived", () => {
  it.each(
    [
      "I heard the team chose CockroachDB.",
      "I read Peter prefers tea.",
      "I know the intern uses Emacs.",
      "I saw Tom choose CockroachDB.",
    ].flatMap((text) => ["team", "other", "unclear"].map((about) => [about, text] as const)),
  )("refuses under a %s label: %s", (about, text) => {
    const evidence = text.slice(0, -1);
    expect(admitProposedFact({ body: evidence, evidence, about }, text).admitted).toBe(false);
  });

  it.each(["team", "other", "unclear"])(
    "refuses the person's own first-person choice the model labels %s (fail closed)",
    (about) => {
      const text = "I chose CockroachDB for the storage of project Atlas.";
      const evidence = text.slice(0, -1);
      expect(admitProposedFact({ body: evidence, evidence, about }, text).admitted).toBe(false);
    },
  );
});

// A model may end its quote with a full stop where the person went on (#4787). Capture resolves the
// quote once and admission judges only the person's own words.
describe("a quote the model closed itself", () => {
  const SAID = "Ich bevorzuge Tabellen und ich brauche Hilfe beim Bericht";
  const QUOTE = "Ich bevorzuge Tabellen";

  function admitOwn(text: string, quote: string, body = quote): FactAdmission {
    return admit(text, originalSpan(text, quote), body);
  }

  function dropOwn(text: string, quote: string, body = quote): FactDropReason | null {
    const admission = admitOwn(text, quote, body);
    return admission.admitted ? null : admission.reason;
  }

  it("stands for the person's own words", () => {
    expect(originalSpan(SAID, `${QUOTE}.`)).toBe(QUOTE);
    expect(admitOwn(SAID, `${QUOTE}.`, QUOTE)).toEqual({ ...admit(SAID, QUOTE), admitted: true });
  });

  it("is never resolved by admission itself, so no caller can judge other words", () => {
    expect(reasonOf(SAID, `${QUOTE}.`, QUOTE)).toBe("evidence-not-verbatim");
  });

  it("admits the sentence of a person who went on without a comma", () => {
    const text =
      "I started a new job at Example Corp last week and I need help with my onboarding plan";
    expect(admitOwn(text, "I started a new job at Example Corp last week.")).toMatchObject({
      admitted: true,
      evidence: "I started a new job at Example Corp last week",
    });
  });

  it.each([
    ["a question mark", "Ich bevorzuge Tabellen?"],
    ["an exclamation mark", "Ich bevorzuge Tabellen!"],
    ["an ellipsis", "Ich bevorzuge Tabellen\u2026"],
    ["several stops", "Ich bevorzuge Tabellen..."],
    ["a quotation mark", "Ich bevorzuge Tabellen.\u201c"],
    ["a comma", "Ich bevorzuge Tabellen,"],
    ["an altered word", "Ich bevorzuge Listen."],
    ["an added word", "Ich bevorzuge nur Tabellen."],
    ["a changed case", "Ich bevorzuge tabellen."],
    ["a mark added inside", "Ich bevorzuge. Tabellen."],
  ])("forgives no other difference: %s", (_, quote) => {
    expect(originalSpan(SAID, quote)).toBe(quote);
    expect(dropOwn(SAID, quote, QUOTE)).toBe("evidence-not-verbatim");
  });

  it.each([".", "...", "\u2026 "])("takes no words from marks alone: %j", (quote) => {
    const text = "Ich bevorzuge Tabellen. Ich brauche Hilfe beim Bericht.";
    expect(dropOwn(text, quote, "Hat einen Hund")).toBe("no-evidence");
  });

  it("keeps the person's own stop and spacing", () => {
    expect(originalSpan("Ich mag  Tee. Und du?", "Ich mag Tee.")).toBe("Ich mag  Tee.");
    expect(originalSpan("Ich mag  Tee, schwarz", "Ich mag Tee.")).toBe("Ich mag  Tee");
  });

  it("finds a quote too long to be admitted, so a rejection of it still holds", () => {
    const long = `Ich nehme Kork ${"und ich rede weiter ".repeat(40)}bis morgen`;
    expect(originalSpan(`${long} und noch mehr`, `${long}.`)).toBe(long);
    expect(dropOwn(`${long} und noch mehr`, `${long}.`, "Nimmt Kork")).toBe("evidence-too-long");
  });

  it("answers a quote of one endless word", () => {
    expect(dropOwn(SAID, `${"x".repeat(60_000)} y.`, QUOTE)).toBe("evidence-too-long");
  });

  it.each([
    ["I use Vim when I am on the server", "I use Vim."],
    ["I use Vim when I am on the server.", "I use Vim"],
    ["I use Vim, if I am on the server", "I use Vim."],
    ["Ich nutze Vim, wenn ich auf dem Server bin", "Ich nutze Vim."],
    ["Ich nutze Vim, falls ich auf dem Server bin", "Ich nutze Vim."],
    ["I use Vim\nwhen I am on the server", "I use Vim."],
    ["I use Vim; when I am on the server", "I use Vim."],
    ["I use Vim: when I am on the server", "I use Vim."],
    ["I use Vim - when I am on the server", "I use Vim."],
    ["I use Vim\u2014when I am on the server", "I use Vim."],
    ["I use Vim when it is 10:30.", "I use Vim"],
  ])("keeps the condition that follows: %s", (text, quote) => {
    const statement = text.replace(/\.$/u, "");
    expect(admitOwn(text, quote)).toMatchObject({ admitted: true, evidence: statement });
  });

  // Where the sentence goes on after the condition, it may limit the statement further.
  it.each([
    ["I deploy when CI passes, and only to staging", "I deploy."],
    ["I use Vim when, and only when, I am on the server", "I use Vim."],
    ["I use Vim when I am on a server, e.g. at 10:30.", "I use Vim"],
    ["Ich nutze Vim, wenn ich auf dem Server bin; sonst nie.", "Ich nutze Vim."],
    ["Ich nutze Vim, wenn ich auf dem Server bin, und ich brauche Hilfe.", "Ich nutze Vim."],
  ])("declines a quote whose condition is not the sentence's end: %s", (text, quote) => {
    expect(dropOwn(text, quote)).toBe("not-clause-boundary");
  });

  it.each(["I use Vim. When you help me, be brief.", "I use Vim\nWhen you help me, be brief."])(
    "leaves a condition that opens its own sentence alone: %j",
    (text) => {
      expect(admitOwn(text, "I use Vim")).toMatchObject({ admitted: true, evidence: "I use Vim" });
    },
  );

  it("reads the question a following condition belongs to", () => {
    expect(dropOwn("I use Vim; when I am on the server?", "I use Vim.")).toBe("question");
  });

  it("drops a condition too long to be kept whole", () => {
    const text = `Ich nutze Vim, wenn ich ${"sehr ".repeat(90)}müde bin`;
    expect(dropOwn(text, "Ich nutze Vim.")).toBe("evidence-too-long");
  });

  it.each([
    ["I use Vim if I am on the server", "I use Vim."],
    ["I use Vim only on the server", "I use Vim."],
    ["Ich nutze Vim wenn ich auf dem Server bin", "Ich nutze Vim."],
    ["Ich mag Tabellen nicht", "Ich mag Tabellen."],
    ["Ich mag Teekannen", "Ich mag Tee."],
  ])("never cuts off what follows: %s", (text, quote) => {
    expect(admitOwn(text, quote)).not.toMatchObject({ evidence: originalSpan(text, quote) });
  });

  it.each([
    ["Ich mag Tabellen, oder?", "Ich mag Tabellen.", "question"],
    ['Er schrieb: "Ich mag Tabellen" in die Mail', "Ich mag Tabellen.", "quoted"],
  ] as const)("judges the sentence the words stand in: %s", (text, quote, reason) => {
    expect(dropOwn(text, quote)).toBe(reason);
  });
});
