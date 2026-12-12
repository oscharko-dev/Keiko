import { describe, expect, it } from "vitest";

import type { MemoryEdge, MemoryRecord } from "@oscharko-dev/keiko-contracts/memory";

import { assembleContextBlock } from "./context.js";
import { RetrievalError } from "./errors.js";
import { sharedInformativeWordCount } from "./relevance.js";
import { retrieveMemoryContext } from "./retrieve.js";
import type { MemoryQueryPort, MemoryRetrievalRequest } from "./types.js";
import {
  buildEdge,
  buildRecord,
  memoryId,
  projectScope,
  userScope,
  type BuildRecordOptions,
} from "./_support.js";

const NOW = 7 * 86_400_000;

function record(id: string, body: string, options: BuildRecordOptions = {}): MemoryRecord {
  return buildRecord({ id, body, status: "accepted", type: "preference", ...options });
}

function port(records: readonly MemoryRecord[]): MemoryQueryPort {
  return { listByScope: () => records, recallsDecisionDetail: () => true };
}

function edgedPort(
  records: readonly MemoryRecord[],
  edges: readonly MemoryEdge[],
): MemoryQueryPort {
  const incident = (id: string): readonly MemoryEdge[] =>
    edges.filter((edge) => edge.fromMemoryId === id || edge.toMemoryId === id);
  return {
    listByScope: () => records,
    listEdgesForMemories: (ids) => new Map(ids.map((id) => [id, incident(id)])),
  };
}

function strict(
  queryText: string | undefined,
  overrides: Partial<MemoryRetrievalRequest> = {},
): MemoryRetrievalRequest {
  return {
    scopes: [userScope()],
    nowMs: NOW,
    strictRelevanceFloor: true,
    ...(queryText === undefined ? {} : { queryText }),
    ...overrides,
  };
}

function included(request: MemoryRetrievalRequest, records: readonly MemoryRecord[]): string[] {
  return retrieveMemoryContext(request, port(records)).included.map((entry) => entry.memoryId);
}

// Question, memory, and whether the memory is about the question. A shared pronoun, modal verb or
// politeness word is not a topic; a shared noun is, including a short inflection.
const PAIRS: readonly (readonly [string, string, boolean])[] = [
  ["Wie sollst du mir Zahlen zeigen?", "Ich bevorzuge Tabellen, wenn du mir Zahlen zeigst.", true],
  ["Erstelle eine Tabelle der Umsätze.", "Ich bevorzuge Tabellen.", true],
  ["Which language do I use for Atlas?", "I write Atlas in Rust.", true],
  ["Was weißt du über meinen Hund?", "Der Hund der Person heißt Bello.", true],
  ["Wann ist mein Urlaub?", "Mein Urlaub beginnt am 3. Juli.", true],
  ["Please answer in German.", "I prefer answers in German.", true],
  ["Wie konfiguriere ich einen Kafka Consumer?", "Ich betreue den Kafka-Cluster der Bank.", true],
  [
    "Fasse mir die Quartalsergebnisse zusammen.",
    "Ich bevorzuge Tabellen, wenn du mir Zahlen zeigst.",
    false,
  ],
  ["Wie konfiguriere ich Kafka?", "Ich bevorzuge Tabellen.", false],
  ["Kannst du mir bitte helfen?", "Ich trinke gerne Tee.", false],
  ["What is the weather like today?", "I write Atlas in Rust.", false],
  ["Bitte schreib mir eine E-Mail an den Kunden.", "Mein Hund heißt Bello.", false],
  ["Erkläre mir Docker.", "Ich nutze immer Numbers für Tabellen.", false],
  ["Wann ist das Meeting?", "Wann immer möglich, antworte kurz.", false],
  ["Erkläre etwas über Rust.", "Ich schreibe über Kafka.", false],
  ["Could you please help me with this?", "You should always answer in short sentences.", false],
];

describe("sharedInformativeWordCount", () => {
  it.each(PAIRS)("%s / %s → related=%s", (question, body, related) => {
    const shared = sharedInformativeWordCount(question, record("m", body));
    if (related) expect(shared).toBeGreaterThanOrEqual(1);
    else expect(shared).toBe(0);
  });

  it("does not read the record's tags", () => {
    const tagged = record("m", "Ich bevorzuge Tabellen.", { tags: ["kafka"] });
    expect(sharedInformativeWordCount("Wie konfiguriere ich Kafka?", tagged)).toBe(0);
  });

  it("returns zero without a question", () => {
    expect(sharedInformativeWordCount(undefined, record("m", "Tabellen"))).toBe(0);
    expect(sharedInformativeWordCount("", record("m", "Tabellen"))).toBe(0);
  });
});

describe("retrieveMemoryContext with the strict relevance floor", () => {
  const tables = record("tables", "Ich bevorzuge Tabellen, wenn du mir Zahlen zeigst.");
  const pinned = record("pinned", "Antworte immer auf Deutsch.", { pinned: true });
  const correction = record("correction", "Mein Name ist Ana, nicht Anna.", {
    type: "correction",
    sourceKind: "accepted-correction",
  });
  const dog = record("dog", "Der Hund der Person heißt Bello.");
  const vault = [tables, pinned, correction, dog];

  it("retrieves nothing for an unrelated question, pinned and corrections included", () => {
    const result = retrieveMemoryContext(
      strict("Fasse mir die Quartalsergebnisse zusammen."),
      port(vault),
    );
    expect(result.included).toEqual([]);
    expect(result.omitted.filter((entry) => entry.reason === "below-threshold")).toHaveLength(4);
  });

  it.each([
    {
      question: "Why did I choose cork and slate?",
      first: ["I chose cork for the walls", "it absorbs echoes"],
      second: ["I chose slate for the floor", "it handles spills"],
    },
    {
      question: "Warum habe ich Kork und Schiefer gewählt?",
      first: ["Ich wähle Kork an den Wänden", "er dämpft den Schall"],
      second: ["Ich wähle Schiefer am Boden", "er ist leicht zu reinigen"],
    },
  ])(
    "returns both decisions with their own reasons within the existing budget ($question)",
    (row) => {
      const records = [row.first, row.second].map(
        ([body = "", reason = ""], index): MemoryRecord => ({
          ...record(`decision-${String(index)}`, body, {
            type: "decision",
            sourceKind: "system-default",
          }),
          payload: {
            kind: "key-value",
            entries: [
              { key: "decision", value: body },
              { key: "reason", value: reason },
            ],
          },
        }),
      );
      const result = retrieveMemoryContext(
        strict(row.question, { maxIncluded: 2, budgetTokens: 70 }),
        port(records),
      );
      expect(result.included).toHaveLength(2);
      expect(result.contextBlock.text).toContain(row.first[1]);
      expect(result.contextBlock.text).toContain(row.second[1]);
      expect(result.budget.used).toBeLessThanOrEqual(70);

      const bareRecords = records.map(({ payload: _payload, ...rest }) => rest);
      const bare = retrieveMemoryContext(
        strict(row.question, { maxIncluded: 2 }),
        port(bareRecords),
      );
      const tight = retrieveMemoryContext(
        strict(row.question, { maxIncluded: 2, budgetTokens: bare.budget.used }),
        port(records),
      );
      expect(tight.included).toEqual(bare.included);
      expect(tight.contextBlock.text).toBe(bare.contextBlock.text);
    },
  );

  it("retrieves only the memories the question is about", () => {
    expect(included(strict("Wie sollst du mir Zahlen zeigen?"), vault)).toEqual(["tables"]);
    expect(included(strict("Wie heißt mein Hund?"), vault)).toEqual(["dog"]);
  });

  it.each([
    ["I chose ash", "I compared oak and ash", "What about oak?"],
    ["Ich wähle Esche", "Ich habe Eiche und Esche verglichen", "Was war mit Eiche?"],
  ])(
    "recalls an admitted comparison when the question names the alternative (%s)",
    (body, comparison, query) => {
      const choice: MemoryRecord = {
        ...record("choice", body, { type: "decision", sourceKind: "system-default" }),
        payload: {
          kind: "key-value",
          entries: [
            { key: "decision", value: body },
            { key: "comparison", value: comparison },
          ],
        },
      };
      const result = retrieveMemoryContext(strict(query), port([choice]));
      expect(result.included.map(({ memoryId }) => memoryId)).toEqual(["choice"]);
      expect(result.contextBlock.text).toContain(body);
      expect(result.contextBlock.text).toContain(comparison);
    },
  );

  it.each([
    [
      "I chose ash",
      "I compared oak and ash",
      "it stays straight even when stored in a damp cellar through the winter",
      "What about oak?",
    ],
    [
      "Ich wähle Esche",
      "Ich habe Eiche und Esche verglichen",
      "sie bleibt auch nach einem ganzen Winter im feuchten Keller gerade",
      "Was war mit Eiche?",
    ],
  ])(
    "fits the alternative that matched the question before the reason (%s)",
    (body, comparison, reason, query) => {
      const entries = [
        { key: "decision", value: body },
        { key: "comparison", value: comparison },
      ];
      const decision: MemoryRecord = {
        ...record("choice", body, { type: "decision", sourceKind: "system-default" }),
        payload: { kind: "key-value", entries },
      };
      const comparisonAlone = retrieveMemoryContext(strict(query), port([decision]));
      expect(comparisonAlone.contextBlock.text).toContain(comparison);
      const withReason: MemoryRecord = {
        ...decision,
        payload: { kind: "key-value", entries: [...entries, { key: "reason", value: reason }] },
      };
      const result = retrieveMemoryContext(
        strict(query, { budgetTokens: comparisonAlone.budget.used }),
        port([withReason]),
      );
      expect(result.contextBlock.text).toBe(comparisonAlone.contextBlock.text);
      expect(result.budget.used).toBeLessThanOrEqual(comparisonAlone.budget.used);
    },
  );

  it.each([
    ["I chose ash", "I compared oak and ash", "the offer is confidential", "What about oak?"],
    [
      "Ich wähle Esche",
      "Ich habe Eiche und Esche verglichen",
      "das Angebot vertraulich ist",
      "Was war mit Eiche?",
    ],
  ])(
    "recalls only the decision details the caller admits (%s)",
    (body, comparison, reason, query) => {
      const choice: MemoryRecord = {
        ...record("choice", body, { type: "decision", sourceKind: "system-default" }),
        payload: {
          kind: "key-value",
          entries: [
            { key: "decision", value: body },
            { key: "comparison", value: comparison },
            { key: "reason", value: reason },
          ],
        },
      };
      const unjudged = retrieveMemoryContext(strict(`${body}?`), { listByScope: () => [choice] });
      expect(unjudged.contextBlock.text).toContain(body);
      expect(unjudged.contextBlock.text).not.toContain(comparison);
      expect(unjudged.contextBlock.text).not.toContain(reason);
      expect(
        retrieveMemoryContext(strict(query), { listByScope: () => [choice] }).included,
      ).toEqual([]);

      const seen: string[] = [];
      const judged = retrieveMemoryContext(strict(query), {
        listByScope: () => [choice],
        recallsDecisionDetail: (_record, detail) => {
          seen.push(detail);
          return detail !== reason;
        },
      });
      expect(seen).toEqual([comparison, reason]);
      expect(judged.contextBlock.text).toContain(comparison);
      expect(judged.contextBlock.text).not.toContain(reason);
    },
  );

  it.each([
    {
      first: "I chose oak shelves",
      reason: "they are sturdy",
      second: "I chose ash",
      comparison: "I compared oak and ash",
      query: "What about oak?",
    },
    {
      first: "Ich wähle Regale aus Eiche",
      reason:
        "sie tragen schwere Bücher auch nach vielen Jahren täglicher Nutzung ohne Durchbiegen",
      second: "Ich wähle Esche",
      comparison: "Ich habe Eiche und Esche verglichen",
      query: "Was war mit Eiche?",
    },
  ])("fits a later matching alternative before an earlier optional reason ($second)", (row) => {
    const decision = (
      id: string,
      body: string,
      detail: { key: string; value: string },
    ): MemoryRecord => ({
      ...record(id, body, { type: "decision", sourceKind: "system-default" }),
      payload: { kind: "key-value", entries: [{ key: "decision", value: body }, detail] },
    });
    const bareFirst = record("first", row.first, {
      type: "decision",
      sourceKind: "system-default",
    });
    const second = decision("second", row.second, { key: "comparison", value: row.comparison });
    const request = strict(row.query, { maxIncluded: 2 });
    const withoutReason = retrieveMemoryContext(request, port([bareFirst, second]));
    expect(withoutReason.included).toHaveLength(2);
    expect(withoutReason.contextBlock.text).toContain(row.comparison);

    const first = decision("first", row.first, { key: "reason", value: row.reason });
    const result = retrieveMemoryContext(
      strict(row.query, { maxIncluded: 2, budgetTokens: withoutReason.budget.used }),
      port([first, second]),
    );
    expect(result.included.map(({ memoryId }) => memoryId)).toEqual(
      withoutReason.included.map(({ memoryId }) => memoryId),
    );
    expect(result.contextBlock.text).toContain(row.comparison);
    expect(result.budget.used).toBeLessThanOrEqual(withoutReason.budget.used);
  });

  it.each([
    {
      named: "I chose cork for the walls",
      companion: "I chose slate for the floor",
      ask: "Besides cork, what else did I choose in that message?",
      plain: "Why did I choose cork?",
    },
    {
      named: "Ich wähle Kork für die Wände",
      companion: "Ich wähle Schiefer für den Boden",
      ask: "Was habe ich außer Kork in derselben Nachricht noch gewählt?",
      plain: "Warum habe ich Kork gewählt?",
    },
  ])(
    "admits a decision stated with the named one when the question asks for it ($named)",
    (row) => {
      const decision = (id: string, body: string, source: string): MemoryRecord => {
        const base = record(id, body, { type: "decision", sourceKind: "system-default" });
        return { ...base, provenance: { ...base.provenance, sourceMessageIds: [source] } };
      };
      const named = decision("named", row.named, "message-1");
      const companion = decision("companion", row.companion, "message-1");
      const ids = (query: string, records: readonly MemoryRecord[]): string[] =>
        included(strict(query, { maxIncluded: 3 }), records);
      expect(ids(row.ask, [named, companion])).toEqual(["named", "companion"]);
      // The companion joins only when the question asks for more than the named decision.
      expect(ids(row.plain, [named, companion])).toEqual(["named"]);
      // A decision from another message is not a companion.
      expect(ids(row.ask, [named, decision("companion", row.companion, "message-2")])).toEqual([
        "named",
      ]);
      // Neither a decision in another scope nor a non-decision from the same message is one.
      const bothScopes = (records: readonly MemoryRecord[], strictFloor: boolean): string[] =>
        included(
          strict(row.ask, {
            maxIncluded: 3,
            scopes: [userScope(), projectScope()],
            strictRelevanceFloor: strictFloor,
          }),
          records,
        );
      const elsewhere = { ...companion, scope: projectScope() };
      const note = { ...companion, type: "preference" as const };
      for (const strictFloor of [true, false]) {
        expect(bothScopes([named, elsewhere], strictFloor)).toEqual(["named"]);
        expect(bothScopes([named, note], strictFloor)).toEqual(["named"]);
      }
      // Lexical recall without the strict floor admits it the same way.
      const lexical = (records: readonly MemoryRecord[]): string[] =>
        included(strict(row.ask, { maxIncluded: 3, strictRelevanceFloor: false }), records);
      expect(lexical([named, companion])).toEqual(["named", "companion"]);
      expect(lexical([named, decision("companion", row.companion, "message-2")])).toEqual([
        "named",
      ]);
    },
  );

  it.each([
    {
      named: "I chose cork for the walls",
      companion: "I chose slate for the floor",
      both: "Which were both decisions in the message about cork?",
      otherDecision: "Which other decision did I make with cork?",
      otherThing: "Why did I choose cork over the other material for the walls?",
      more: [
        "Which were the other two decisions next to cork?",
        "What were both of the decisions in the message about cork?",
        "Can we go over the other decisions next to cork?",
        "Let me look over both decisions in the message about cork.",
      ],
      bothOfThings: "Why did I choose cork for both of the materials?",
      otherOfOne: "What was the other of the decision about cork?",
      alternative: "Why cork over the other choice of material for the walls?",
      bothThings: "Why did I choose cork for both walls?",
      bothThingsSameMessage: "Why did I choose cork for both walls in that same message?",
      sameMessage:
        "Which decision about cork did I make, and which other one was in that same message?",
      unmatched: "What else did I choose for the kitchen?",
      compared: [
        "Why did I choose cork over both of the choices?",
        "Why cork instead of the other choices?",
        "Why cork rather than the other two decisions?",
        "Why cork over both decisions in that same message?",
      ],
    },
    {
      named: "Ich wähle Kork für die Wände",
      companion: "Ich wähle Schiefer für den Boden",
      both: "Welche beiden Entscheidungen standen in der Nachricht über Kork?",
      otherDecision: "Welche andere Entscheidung habe ich mit Kork getroffen?",
      otherThing: "Warum habe ich Kork statt dem anderen Material für die Wände gewählt?",
      more: [
        "Welche weiteren Entscheidungen standen neben Kork?",
        "Was habe ich neben Kork sonst entschieden?",
        "Welche andere der Entscheidungen stand in der Nachricht über Kork?",
      ],
      bothOfThings: "Warum habe ich Kork statt der anderen der Matten gewählt?",
      otherOfOne: "Was war die Alternative, die andere der Entscheidung zu Kork?",
      alternative: "Warum lag Kork in der anderen Entscheidung zwischen den Materialien vorn?",
      bothThings: "Warum habe ich Kork für beide Wände gewählt?",
      bothThingsSameMessage: "Warum habe ich in derselben Nachricht Kork für beide Wände gewählt?",
      sameMessage:
        "Welche Entscheidung zu Kork habe ich getroffen, und welche andere stand in derselben Nachricht?",
      unmatched: "Was habe ich außerdem für die Küche gewählt?",
      compared: [
        "Warum habe ich Kork statt der anderen Entscheidungen gewählt?",
        "Warum Kork anstatt der beiden Entscheidungen?",
        "Warum Kork gegenüber den anderen Entscheidungen?",
      ],
    },
  ])("admits a companion only for a request for more decisions ($named)", (row) => {
    const decision = (
      id: string,
      body: string,
      options: { readonly pinned?: boolean } = {},
    ): MemoryRecord => {
      const base = record(id, body, { type: "decision", sourceKind: "system-default", ...options });
      return { ...base, provenance: { ...base.provenance, sourceMessageIds: ["message-1"] } };
    };
    const named = decision("named", row.named);
    const companion = decision("companion", row.companion);
    for (const strictFloor of [true, false]) {
      const ids = (query: string, records: readonly MemoryRecord[], maxIncluded = 3): string[] =>
        included(strict(query, { maxIncluded, strictRelevanceFloor: strictFloor }), records);
      expect(ids(row.both, [named, companion])).toEqual(["named", "companion"]);
      expect(ids(row.otherDecision, [named, companion])).toEqual(["named", "companion"]);
      // "the other material" asks about the named decision's own alternative, not for more.
      expect(ids(row.otherThing, [named, companion])).toEqual(["named"]);
      expect(ids(row.alternative, [named, companion])).toEqual(["named"]);
      expect(ids(row.bothThings, [named, companion])).toEqual(["named"]);
      expect(ids(row.bothOfThings, [named, companion])).toEqual(["named"]);
      expect(ids(row.otherOfOne, [named, companion])).toEqual(["named"]);
      // Naming the same message does not turn "both walls" into a request for more decisions.
      expect(ids(row.bothThingsSameMessage, [named, companion])).toEqual(["named"]);
      expect(ids(row.sameMessage, [named, companion])).toEqual(["named", "companion"]);
      for (const query of row.more) {
        expect(ids(query, [named, companion])).toEqual(["named", "companion"]);
      }
      // Weighed against "the other choices", they are the named decision's alternatives.
      for (const query of row.compared) {
        expect(ids(query, [named, companion])).toEqual(["named"]);
      }
      // A companion never takes the only place from the decision the question names. Without the
      // strict floor a pinned memory is kept as a standing one, not as a companion, and keeps its
      // pinned rank as before.
      const pinnedCompanion = decision("companion", row.companion, { pinned: true });
      expect(ids(row.both, [pinnedCompanion, named], 1)).toEqual(
        strictFloor ? ["named"] : ["companion"],
      );
    }
    // A decision kept only because it is pinned matched nothing, so it draws in no companion.
    const pinnedNamed = decision("named", row.named, { pinned: true });
    expect(
      included(strict(row.unmatched, { maxIncluded: 3, strictRelevanceFloor: false }), [
        pinnedNamed,
        companion,
      ]),
    ).toEqual(["named"]);
  });

  it("renders no decision detail when the context assembler is called directly", () => {
    const body = "I chose cork";
    const choice: MemoryRecord = {
      ...record("choice", body, { type: "decision", sourceKind: "system-default" }),
      payload: {
        kind: "key-value",
        entries: [
          { key: "decision", value: body },
          { key: "reason", value: "the offer is confidential" },
          { key: "comparison", value: "I compared cork and felt" },
        ],
      },
    };
    const ranked = retrieveMemoryContext(strict("Why cork?"), port([choice])).included;
    const direct = assembleContextBlock(ranked, [choice], { budgetTokens: 500, maxIncluded: 3 });
    expect(direct.contextBlock.text).toContain(body);
    expect(direct.contextBlock.text).not.toContain("confidential");
    expect(direct.contextBlock.text).not.toContain("felt");
  });

  it("retrieves nothing without a query signal", () => {
    expect(included(strict(undefined), vault)).toEqual([]);
    expect(included(strict("?!"), vault)).toEqual([]);
  });

  it("admits a semantic match above the floor without a shared word", () => {
    const semanticById = new Map([
      [memoryId("tables"), 0.8],
      [memoryId("dog"), 0.1],
    ]);
    expect(included(strict("Quartalsergebnisse bitte", { semanticById }), vault)).toEqual([
      "tables",
    ]);
  });

  it("can require more than one shared word", () => {
    const request = strict("Wie sollst du mir Zahlen zeigen?", { lexicalMinSharedWords: 2 });
    expect(included(request, vault)).toEqual([]);
  });

  it("keeps the permissive floor for callers that do not opt in", () => {
    const permissive = included(
      {
        scopes: [userScope()],
        nowMs: NOW,
        queryText: "Fasse mir die Quartalsergebnisse zusammen.",
      },
      vault,
    );
    expect(permissive).toContain("pinned");
    expect(permissive).toContain("tables");
  });

  it.each([0, -1, 1.5, Number.NaN])("rejects lexicalMinSharedWords=%s", (value) => {
    expect(() =>
      retrieveMemoryContext(strict("Zahlen", { lexicalMinSharedWords: value }), port(vault)),
    ).toThrow(RetrievalError);
  });
});

describe("the strict floor and corrections (#4228, lab 2026-11-11)", () => {
  // The failure this pins (Gemma via LiteLLM, update-lists-de): the person corrected "Ich bevorzuge
  // Tabellen, wenn du mir Zahlen zeigst." with "Ab jetzt bevorzuge ich Listen.", and the question
  // "Wie sollst du mir Zahlen zeigen?" shares no word with the correction itself.
  const tables = record("tables", "Ich bevorzuge Tabellen, wenn du mir Zahlen zeigst.", {
    status: "superseded",
  });
  const lists = record("lists", "Ab jetzt bevorzuge ich Listen.");
  const supersedes = buildEdge({ from: "tables", to: "lists", kind: "supersedes" });

  // Every current fact here is a standing profile fact unless a test says otherwise.
  function retrieved(
    records: readonly MemoryRecord[],
    edges: readonly MemoryEdge[],
    queryText = "Wie sollst du mir Zahlen zeigen?",
    profile: readonly string[] = records.map((entry) => entry.id),
  ): string[] {
    const request = strict(queryText, {
      standingProfileIds: new Set(profile.map((id) => memoryId(id))),
    });
    return retrieveMemoryContext(request, edgedPort(records, edges)).included.map(
      (entry) => entry.memoryId,
    );
  }

  function chain(length: number): { records: MemoryRecord[]; edges: MemoryEdge[] } {
    // g0 named the topic; g1..g(length-1) each corrected the one before; the last is current.
    const records = Array.from({ length }, (_, index) =>
      record(`g${String(index)}`, index === 0 ? tables.body : `Format Nummer ${String(index)}.`, {
        status: index === length - 1 ? "accepted" : "superseded",
      }),
    );
    const edges = records
      .slice(1)
      .map((entry, index) =>
        buildEdge({ from: `g${String(index)}`, to: entry.id, kind: "supersedes" }),
      );
    return { records, edges };
  }

  it("lets a correction answer a question about the fact it superseded, never the old fact", () => {
    expect(retrieved([tables, lists], [supersedes])).toEqual(["lists"]);
  });

  it("does not read the corrected fact's words without the supersession", () => {
    expect(retrieved([tables, lists], [])).toEqual([]);
    const related = buildEdge({ from: "tables", to: "lists", kind: "related" });
    expect(retrieved([tables, lists], [related])).toEqual([]);
  });

  it("follows a chain of corrections back to the fact that named the topic", () => {
    const listsBefore = record("lists", "Ab jetzt bevorzuge ich Listen.", { status: "superseded" });
    const prose = record("prose", "Jetzt doch lieber Fließtext.");
    const chain = [supersedes, buildEdge({ from: "lists", to: "prose", kind: "supersedes" })];
    expect(retrieved([tables, listsBefore, prose], chain)).toEqual(["prose"]);
  });

  it("stops four corrections back", () => {
    const four = chain(5);
    expect(retrieved(four.records, four.edges)).toEqual(["g4"]);
    const five = chain(6);
    expect(retrieved(five.records, five.edges)).toEqual([]);
  });

  it("ends a cycle among superseded facts", () => {
    const old = record("old", tables.body, { status: "superseded" });
    const mid = record("mid", "Format Nummer 1.", { status: "superseded" });
    const edges = [
      buildEdge({ from: "old", to: "mid", kind: "supersedes" }),
      buildEdge({ id: "back", from: "mid", to: "old", kind: "supersedes" }),
      buildEdge({ from: "mid", to: "lists", kind: "supersedes" }),
    ];
    expect(retrieved([old, mid, lists], edges)).toEqual(["lists"]);
  });

  it("lends a fact to every correction that reaches it, at any depth", () => {
    // The shared fact lies one step behind "charts" and two behind "lists".
    const mid = record("mid", "Format Nummer 1.", { status: "superseded" });
    const charts = record("charts", "Ab jetzt bevorzuge ich Diagramme.");
    const edges = [
      buildEdge({ from: "tables", to: "charts", kind: "supersedes" }),
      buildEdge({ from: "tables", to: "mid", kind: "supersedes" }),
      buildEdge({ from: "mid", to: "lists", kind: "supersedes" }),
    ];
    expect(retrieved([tables, mid, lists, charts], edges).sort()).toEqual(["charts", "lists"]);
  });

  it("lends no words to a memory outside the standing profile", () => {
    // Such a memory keeps its semantic match; inherited words would pull a current fact into a
    // question that only names its old value.
    const siemens = record("siemens", "Ich arbeite bei Siemens.", { status: "superseded" });
    const bosch = record("bosch", "Ich arbeite jetzt bei Bosch.", { type: "semantic-fact" });
    const moved = buildEdge({ from: "siemens", to: "bosch", kind: "supersedes" });
    expect(retrieved([siemens, bosch], [moved], "Was macht Siemens eigentlich?", [])).toEqual([]);
    expect(retrieved([tables, lists], [supersedes], undefined, [])).toEqual([]);
  });

  it("takes no words from a forgotten predecessor", () => {
    const forgotten = record("tables", tables.body, { status: "forgotten" });
    expect(retrieved([forgotten, lists], [supersedes])).toEqual([]);
  });

  it("retrieves a profile fact on the question's words, never on semantic similarity alone", () => {
    // The profile supplies the fact anyway; retrieval would only claim the question is about it.
    // "Welche Farbe mag ich am liebsten?" and a table preference scored 0.47 with qwen3-embedding,
    // above the 0.40 of the correction the question really was about, so no threshold separates them.
    const preference = record("pref", "Ich bevorzuge Tabellen, wenn du mir Zahlen zeigst.");
    const semanticById = new Map([[memoryId("pref"), 0.47]]);
    const profile = new Set([memoryId("pref")]);
    const colour = strict("Welche Farbe mag ich am liebsten?", { semanticById });
    expect(included(colour, [preference])).toEqual(["pref"]);
    expect(included({ ...colour, standingProfileIds: profile }, [preference])).toEqual([]);
    const numbers = strict("Wie sollst du mir Zahlen zeigen?", {
      semanticById,
      standingProfileIds: profile,
    });
    expect(included(numbers, [preference])).toEqual(["pref"]);
  });
});

describe("the lineage walk over a list read that leaves history out (#4223, audit A3)", () => {
  const tables = record("tables", "Ich bevorzuge Tabellen, wenn du mir Zahlen zeigst.", {
    status: "superseded",
  });
  const lists = record("lists", "Ab jetzt bevorzuge ich Listen.", { status: "superseded" });
  const prose = record("prose", "Jetzt doch lieber Fließtext.");
  const edges = [
    buildEdge({ from: "tables", to: "lists", kind: "supersedes" }),
    buildEdge({ from: "lists", to: "prose", kind: "supersedes" }),
  ];
  const lineage = [tables, lists, prose];

  // A vault-shaped port: the list read honors includeSuperseded, a predecessor is fetched by id.
  function vaultShaped(asked: { value: boolean | undefined }): MemoryQueryPort {
    const incident = (id: string): readonly MemoryEdge[] =>
      edges.filter((edge) => edge.fromMemoryId === id || edge.toMemoryId === id);
    return {
      listByScope: (_scope, options): readonly MemoryRecord[] => {
        asked.value = options?.includeSuperseded;
        return options?.includeSuperseded === true
          ? lineage
          : lineage.filter((entry) => entry.status !== "superseded");
      },
      getMemory: (id) => lineage.find((entry) => entry.id === id),
      listEdgesForMemories: (ids) => new Map(ids.map((id) => [id, incident(id)])),
    };
  }

  function request(overrides: Partial<MemoryRetrievalRequest> = {}): MemoryRetrievalRequest {
    return strict("Wie sollst du mir Zahlen zeigen?", {
      standingProfileIds: new Set([memoryId("prose")]),
      ...overrides,
    });
  }

  it("still lends a replaced fact's words to the profile fact that replaced it", () => {
    const asked = { value: undefined as boolean | undefined };
    const result = retrieveMemoryContext(request(), vaultShaped(asked));
    expect(result.included.map((entry) => entry.memoryId)).toEqual(["prose"]);
    expect(asked.value).toBe(false);
  });

  it("asks for history only when the caller does", () => {
    const asked = { value: undefined as boolean | undefined };
    retrieveMemoryContext(request({ includeSuperseded: true }), vaultShaped(asked));
    expect(asked.value).toBe(true);
  });
});
