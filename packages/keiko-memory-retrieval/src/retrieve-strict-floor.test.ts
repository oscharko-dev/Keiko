import { describe, expect, it } from "vitest";

import {
  memoryWordsText,
  type MemoryEdge,
  type MemoryId,
  type MemoryRecord,
} from "@oscharko-dev/keiko-contracts/memory";

import { RetrievalError } from "./errors.js";
import { MIN_BACKGROUND_DOCUMENTS, sharedInformativeWordCountInText } from "./relevance.js";
import { retrieveMemoryContext } from "./retrieve.js";
import type { MemoryQueryPort, MemoryRetrievalRequest, MemoryWordBackground } from "./types.js";
import {
  buildEdge,
  buildRecord,
  memoryId,
  userScope,
  type BuildRecordOptions,
} from "./_support.js";

const NOW = 7 * 86_400_000;

function record(id: string, body: string, options: BuildRecordOptions = {}): MemoryRecord {
  return buildRecord({ id, body, status: "accepted", type: "preference", ...options });
}

function port(records: readonly MemoryRecord[]): MemoryQueryPort {
  return { listByScope: () => records };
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

// Question, memory, and whether the memory is about the question, read without any pool: a shared
// word of three characters or more counts, including a short inflection. Which words many memories
// share, and so name no topic, the retrieval pool decides (#4205 L5, see the vault below).
const PAIRS: readonly (readonly [string, string, boolean])[] = [
  ["Wie sollst du mir Zahlen zeigen?", "Ich bevorzuge Tabellen, wenn du mir Zahlen zeigst.", true],
  ["Erstelle eine Tabelle der Umsätze.", "Ich bevorzuge Tabellen.", true],
  ["Which language do I use for Atlas?", "I write Atlas in Rust.", true],
  ["Was weißt du über meinen Hund?", "Der Hund der Person heißt Bello.", true],
  ["Wann ist mein Urlaub?", "Mein Urlaub beginnt am 3. Juli.", true],
  ["Please answer in German.", "I prefer answers in German.", true],
  ["Wie konfiguriere ich einen Kafka Consumer?", "Ich betreue den Kafka-Cluster der Bank.", true],
  ["Kannst du mir bitte helfen?", "Ich trinke gerne Tee.", false],
  ["What is the weather like today?", "I write Atlas in Rust.", false],
  ["Bitte schreib mir eine E-Mail an den Kunden.", "Mein Hund heißt Bello.", false],
  ["Erkläre mir Docker.", "Ich nutze immer Numbers für Tabellen.", false],
];

describe("sharedInformativeWordCountInText", () => {
  it.each(PAIRS)("%s / %s → related=%s", (question, body, related) => {
    const shared = sharedInformativeWordCountInText(question, memoryWordsText(record("m", body)));
    if (related) expect(shared).toBeGreaterThanOrEqual(1);
    else expect(shared).toBe(0);
  });

  it("does not read the record's tags", () => {
    const tagged = record("m", "Er bevorzugt Tabellen.", { tags: ["kafka"] });
    expect(
      sharedInformativeWordCountInText("Wie konfiguriere ich Kafka?", memoryWordsText(tagged)),
    ).toBe(0);
  });

  it("returns zero without a question", () => {
    expect(
      sharedInformativeWordCountInText(undefined, memoryWordsText(record("m", "Tabellen"))),
    ).toBe(0);
    expect(sharedInformativeWordCountInText("", memoryWordsText(record("m", "Tabellen")))).toBe(0);
  });
});

describe("retrieveMemoryContext with the strict relevance floor", () => {
  it("never admits a memory by a short name alone, in either profile", () => {
    const records = [record("ci", "CI uses isolated workers.")];
    for (const profile of [{}, { strictRelevanceProfile: "coding" }] as const) {
      expect(included(strict("Explain CI", profile), records)).toEqual([]);
      expect(included(strict("Explain the CI workers", profile), records)).toEqual(["ci"]);
    }
  });

  const tables = record("tables", "Ich bevorzuge Tabellen, wenn du mir Zahlen zeigst.");
  const pinned = record("pinned", "Antworte mir immer auf Deutsch.", { pinned: true });
  const correction = record("correction", "Mein Name ist Ana, nicht Anna.", {
    type: "correction",
    sourceKind: "accepted-correction",
  });
  const dog = record("dog", "Mein Hund heißt Bello.");
  // Words most of the memories state ("mir", "mein") name no topic in this vault (relevance.ts
  // poolWordsOf); how a store where they are a minority behaves is pinned below.
  const brief = record("brief", "Schreib mir kurz und knapp.");
  const holiday = record("holiday", "Mein Urlaub beginnt im Juli.");
  const food = record("food", "Mein Lieblingsessen ist Pasta, schick mir Rezepte.");
  const office = record("office", "Mein Büro liegt in Köln, schreib mir dorthin.");
  const vault = [tables, pinned, correction, dog, brief, holiday, food, office];

  it("retrieves nothing for an unrelated question, pinned and corrections included", () => {
    const result = retrieveMemoryContext(
      strict("Fasse mir die Quartalsergebnisse zusammen."),
      port(vault),
    );
    expect(result.included).toEqual([]);
    expect(result.omitted.filter((entry) => entry.reason === "below-threshold")).toHaveLength(8);
  });

  it("retrieves only the memories the question is about", () => {
    expect(included(strict("Wie sollst du mir Zahlen zeigen?"), vault)).toEqual(["tables"]);
    expect(included(strict("Wie heißt mein Hund?"), vault)).toEqual(["dog"]);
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
    // Pinned rules and corrections apply whatever the wording; "mir", which half of the vault
    // states, touches no memory (review of #4205 L5).
    expect(permissive).toContain("pinned");
    expect(permissive).toContain("correction");
    expect(permissive).not.toContain("tables");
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
    // Every fact says "ich", so the shared "ich" of the question names no topic.
    const facts = [
      preference,
      record("tea", "Ich trinke Tee."),
      record("home", "Ich wohne in Bonn."),
      record("bike", "Ich fahre Rad."),
      record("work", "Ich arbeite in Köln."),
      record("garden", "Ich gieße abends den Garten."),
      record("music", "Ich höre gern Jazz."),
      record("sport", "Ich laufe jeden Morgen."),
    ];
    const colour = strict("Welche Farbe mag ich am liebsten?", { semanticById });
    expect(included(colour, facts)).toEqual(["pref"]);
    expect(included({ ...colour, standingProfileIds: profile }, facts)).toEqual([]);
    const numbers = strict("Wie sollst du mir Zahlen zeigen?", {
      semanticById,
      standingProfileIds: profile,
    });
    expect(included(numbers, facts)).toEqual(["pref"]);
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

// Review of #4205 L5: the common-word rule must never cost a question the topic it asks about.
describe("the strict floor keeps the topic a question asks about", () => {
  it("counts candidates, distinct common terms and lexical rejections separately from budget loss", () => {
    const records = ["orchard cherry", "orchard fig", "orchard pear", "orchard kiwi"].map(
      (text, index) => record(String(index), text),
    );
    const result = retrieveMemoryContext(
      strict("orchard orchard kiwi fig", { maxIncluded: 1 }),
      port(records),
    );
    expect(result.lexicalEvidence).toEqual({ poolSize: 4, commonQueryWords: 1, floorDrops: 2 });
    expect(result.included).toHaveLength(1);
    expect(JSON.stringify(result.lexicalEvidence)).not.toContain("orchard");
  });

  it.each([
    ["orchard", "common-only"],
    ["is it?", "no-topic"],
    ["orchard cherry", undefined],
    [undefined, undefined],
  ])("reports the missing topic signal for %s without sending words", (query, expected) => {
    const records = ["cherry", "fig", "pear", "kiwi"].map((fruit) =>
      record(fruit, `orchard ${fruit}`),
    );
    const result = retrieveMemoryContext(strict(query), port(records));
    expect(result.lexicalEvidence?.queryWordGap).toBe(expected);
    expect(JSON.stringify(result.lexicalEvidence)).not.toContain("orchard");
  });

  it("retrieves both of two memories about the topic in a small store", () => {
    const records = [
      record("pg16", "Wir nutzen Postgres 16."),
      record("pgcluster", "Postgres läuft im Cluster."),
      record("tea", "Ich trinke Tee."),
      record("bike", "Ich fahre Rad."),
    ];
    expect(included(strict("Welche Postgres Version?"), records).sort()).toEqual([
      "pg16",
      "pgcluster",
    ]);
  });

  it("retrieves a topic many memories of a large store state", () => {
    const filler = Array.from({ length: 60 }, (_, index) =>
      record(`filler${String(index)}`, `Ich mag Nummer ${String(index)}.`),
    );
    const java = Array.from({ length: 12 }, (_, index) =>
      record(`java${String(index)}`, `Ich pflege Java Modul ${String(index)}.`),
    );
    const found = included(strict("Welche Java Module pflege ich?", { maxIncluded: 50 }), [
      ...filler,
      ...java,
    ]);
    expect(found.filter((id) => id.startsWith("java"))).toHaveLength(12);
    expect(found.filter((id) => id.startsWith("filler"))).toEqual([]);
  });
});

// Review of #4205 L5: what the rule gives up, pinned so a change to it is a decision.
describe("the strict floor where a function word is a minority of the store", () => {
  it("lets a memory through on a word fewer than half of the memories state (fail toward recall)", () => {
    const records = [
      record("tables", "Ich bevorzuge Tabellen, wenn du mir Zahlen zeigst."),
      record("tea", "Ich trinke Tee."),
      record("bike", "Er fährt Rad."),
      record("home", "Sie wohnt in Bonn."),
    ];
    expect(included(strict("Fasse mir die Quartalsergebnisse zusammen."), records)).toEqual([
      "tables",
    ]);
  });

  it("supplies nothing for a question whose only shared word most memories state", () => {
    const records = [
      record("audit", "The audit review is in room Sycamore."),
      record("lunch", "The lunch is at noon."),
      record("bus", "The bus leaves at eight."),
      record("desk", "The desk is by the window."),
      record("jazz", "Paul likes jazz."),
    ];
    expect(included(strict("Which colour is the moon?"), records)).toEqual([]);
  });
});

// #4841: how the person writes, read from counts of their own messages, decides which question
// words name no topic; with too few messages a shared word alone is no evidence.
describe("the strict floor over the person's message background", () => {
  // Counts as a word index of the person's messages gives them: one set of written words each.
  function background(messages: readonly string[]): MemoryWordBackground {
    const documents = messages.map(
      (message) => new Set(message.toLocaleLowerCase("und").split(/[^\p{L}\p{N}\p{M}]+/u)),
    );
    return {
      documentCount: documents.length,
      documentsStating: (word) => documents.filter((document) => document.has(word)).length,
    };
  }
  const records = [
    record("tables", "Ich bevorzuge Tabellen, wenn du mir Zahlen zeigst."),
    record("tea", "Ich trinke Tee."),
    record("bike", "Er fährt Rad."),
    record("home", "Sie wohnt in Bonn."),
  ];
  const writesMir = [
    ...Array.from({ length: 12 }, (_, index) => `Kannst du mir Datei ${String(index)} zeigen?`),
    ...Array.from({ length: 48 }, (_, index) => `Ich prüfe den Build ${String(index)}.`),
  ];

  it("keeps a word the person writes in more than one of ten messages from naming a topic", () => {
    const request = strict("Fasse mir die Quartalsergebnisse zusammen.", {
      wordBackground: background(writesMir),
    });
    expect(included(request, records)).toEqual([]);
  });

  it("still recalls on a word the person rarely writes", () => {
    const request = strict("Wie soll ich Tabellen zeigen?", {
      wordBackground: background(writesMir),
    });
    expect(included(request, records)).toEqual(["tables"]);
  });

  it("reads a word with an accent the way the person wrote it", () => {
    const writesFuer = Array.from(
      { length: 60 },
      (_, index) => `Ein Test für Fall ${String(index)}.`,
    );
    const request = strict("Was gilt für Bonn?", { wordBackground: background(writesFuer) });
    expect(included(request, [record("bonn", "Ich fahre für eine Woche nach Bonn.")])).toEqual([
      "bonn",
    ]);
    expect(
      included(strict("Was gilt für Hamburg?", { wordBackground: background(writesFuer) }), [
        record("bonn", "Ich fahre für eine Woche nach Bonn."),
      ]),
    ).toEqual([]);
  });

  it("reads a word written with combining marks as one word", () => {
    const writesPlease = Array.from(
      { length: 60 },
      (_, index) => `कृपया फ़ाइल ${String(index)} खोलो`,
    );
    const request = strict("कृपया रिपोर्ट दिखाओ", { wordBackground: background(writesPlease) });
    expect(included(request, [record("tea", "कृपया चाय बनाओ")])).toEqual([]);
    const topic = strict("दार्जिलिंग कब", { wordBackground: background(writesPlease) });
    expect(included(topic, [record("tea", "दार्जिलिंग चाय बनाओ")])).toEqual(["tea"]);
  });

  it.each([0, 1, 19])("finds a just learned fact by one topic at %i messages (#4841)", (count) => {
    const request = strict("Atlas", {
      strictRelevanceProfile: "chat",
      wordBackground: background(Array<string>(count).fill("Atlas")),
    });
    const facts = [record("build", "Atlas uses pnpm."), record("tea", "Tea is cold.")];
    expect(included(request, facts)).toEqual(["build"]);
    expect(included({ ...request, lexicalMinSharedWords: 2 }, facts)).toEqual([]);
    expect(included({ ...request, strictRelevanceProfile: "coding" }, facts)).toEqual([]);
  });

  it.each([20, MIN_BACKGROUND_DOCUMENTS - 1])(
    "denies uncorroborated lexical Chat recall with %i messages (#4841)",
    (count) => {
      const request = strict("Zeige mir Zahlen in Tabellen.", {
        strictRelevanceProfile: "chat",
        wordBackground: background(Array<string>(count).fill("Build")),
      });
      expect(included(request, [record("report", "Zahlen in Tabellen")])).toEqual([]);
    },
  );

  it("requires independent history counts for a new Chat fact below 50 messages", () => {
    const facts = [record("report", "Zahlen in Tabellen"), record("tea", "Bring mir Tee")];
    const request = strict("Zeige mir Zahlen in Tabellen.", {
      strictRelevanceProfile: "chat",
      wordBackground: background(["Zahlen", "Zahlen", ...Array<string>(18).fill("Build")]),
    });
    expect(included(request, facts)).toEqual(["report"]);
    expect(included({ ...request, strictRelevanceProfile: "coding" }, facts)).toEqual([]);
    expect(included({ ...request, lexicalMinSharedWords: 3 }, facts)).toEqual([]);
    expect(included({ ...request, queryText: "Zahlen" }, facts)).toEqual([]);
    const currentOnly = background(["Zahlen", ...Array<string>(19).fill("Build")]);
    expect(included({ ...request, wordBackground: currentOnly }, facts)).toEqual([]);
    const frequent = background(["Zahlen", "Zahlen", "Zahlen", ...Array<string>(17).fill("Build")]);
    expect(included({ ...request, wordBackground: frequent }, facts)).toEqual([]);
  });

  it("keeps repeated background words out even in a short Chat", () => {
    const request = strict("Zeige mir Zahlen", {
      strictRelevanceProfile: "chat",
      wordBackground: background(writesMir.slice(0, 20)),
    });
    expect(included(request, [record("audit", "Zeige mir Akten")])).toEqual([]);
  });

  it("cannot manufacture corroboration by inflecting a word", () => {
    const request = strict("Tabelle Tabellen", {
      strictRelevanceProfile: "chat",
      wordBackground: background(Array<string>(20).fill("Build")),
    });
    expect(included(request, records)).toEqual([]);
  });

  it("rejects incidental overlap without an independent Chat signal (#4841)", () => {
    const facts = [record("tea", "The tea is in this box.", { type: "semantic-fact" })];
    const request = strict("Explain the use of this API", {
      strictRelevanceProfile: "chat",
      wordBackground: background(Array<string>(20).fill("Review")),
    });
    expect(included(request, facts)).toEqual([]);
  });

  it.each([0, 1, 19, 20, 49, 50])(
    "keeps earlier values private on a single standing match at %i messages (#4841)",
    (count) => {
      const current = record("new", "Use pnpm.");
      const old = record("old", "Use npm.", { status: "superseded" });
      const port = edgedPort(
        [old, current],
        [buildEdge({ from: "old", to: "new", kind: "supersedes" })],
      );
      const request = strict("Which package manager should I use?", {
        strictRelevanceProfile: "chat",
        wordBackground: background(
          Array.from({ length: count }, (_, i) => (i < 2 ? "Use" : "Build")),
        ),
        standingProfileIds: new Set([current.id]),
      });
      const history: MemoryQueryPort = {
        ...port,
        getMemory: (id) => [current, old].find((item) => item.id === id),
      };
      const result = retrieveMemoryContext(request, history);
      expect(result.contextBlock.memories.flatMap((entry) => entry.earlierValues ?? [])).toEqual(
        [],
      );
      expect(JSON.stringify(result.contextBlock)).not.toContain("Use npm.");
      expect(result.included).toEqual([]);
      const outside = retrieveMemoryContext(
        { ...request, standingProfileIds: new Set<MemoryId>() },
        history,
      );
      expect(JSON.stringify(outside.contextBlock)).not.toContain("Use npm.");
      const supported = retrieveMemoryContext({ ...request, queryText: "Use pnpm?" }, history);
      expect(supported.contextBlock.memories[0]?.earlierValues).toEqual([old.body]);
    },
  );

  it("cannot use two distinct inflections of a single stored word as separate evidence", () => {
    const request = strict("tested testing", {
      strictRelevanceProfile: "chat",
      wordBackground: background(["tested", "tested", ...Array<string>(18).fill("Build")]),
    });
    expect(included(request, [record("audit", "test")])).toEqual([]);
  });

  it("only moves an already selected profile entry on one match at 20 messages", () => {
    const request = strict("Tabellen", {
      strictRelevanceProfile: "chat",
      wordBackground: background(Array<string>(20).fill("Build")),
      standingProfileIds: new Set([memoryId("tables")]),
    });
    expect(included(request, records)).toEqual(["tables"]);
    expect(included({ ...request, wordBackground: undefined }, records)).toEqual([]);
    expect(included({ ...request, queryText: "Tee" }, records)).toEqual([]);
    expect(included({ ...request, queryText: "Bonn" }, records)).toEqual([]);
  });

  it("keeps current semantic evidence independent of the short Chat index", () => {
    const current = record("build", "The Atlas build uses pnpm.");
    const request = strict("Package tooling", {
      strictRelevanceProfile: "chat",
      wordBackground: background([]),
      semanticById: new Map([[current.id, 0.9]]),
      scoredVersions: new Map([[current.id, current.updatedAt]]),
    });
    expect(included(request, [current])).toEqual(["build"]);
    const stale = new Map([[current.id, current.updatedAt - 1]]);
    expect(included({ ...request, scoredVersions: stale }, [current])).toEqual([]);
  });

  it("denies lexical Chat recall when a word count exceeds the history size", () => {
    const request = strict("Tabellen Zahlen", {
      strictRelevanceProfile: "chat",
      wordBackground: { documentCount: 1, documentsStating: () => 2 },
      standingProfileIds: new Set([memoryId("tables")]),
    });
    expect(included(request, records)).toEqual([]);
  });

  it("rejects a negative count even when another form has a valid count", () => {
    const request = strict("für fur", {
      strictRelevanceProfile: "chat",
      wordBackground: { documentCount: 20, documentsStating: (form) => (form === "für" ? -1 : 1) },
      standingProfileIds: new Set([memoryId("trip")]),
    });
    expect(included(request, [record("trip", "für Bonn")])).toEqual([]);
  });

  it("requires another topic besides two inflections of the same indexed match", () => {
    const request = strict("Tabelle Tabellen", {
      strictRelevanceProfile: "chat",
      wordBackground: background(["Tabelle", "Tabelle", ...Array<string>(18).fill("Build")]),
    });
    expect(included(request, [record("report", "Tabelle Tabellen")])).toEqual([]);
  });

  it("keeps the common-word veto when Chat reaches the history floor", () => {
    const request = strict("Zeige mir Zahlen", {
      strictRelevanceProfile: "chat",
      wordBackground: background(writesMir.slice(0, MIN_BACKGROUND_DOCUMENTS)),
    });
    expect(
      included(request, [record("audit", "Bring mir Akten"), record("data", "Zahlen")]),
    ).toEqual(["data"]);
  });

  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "fails closed on an invalid Chat history size %s",
    (documentCount) => {
      const request = strict("Tabellen Zahlen", {
        strictRelevanceProfile: "chat",
        wordBackground: { documentCount, documentsStating: () => 0 },
        standingProfileIds: new Set([memoryId("tables")]),
      });
      expect(included(request, records)).toEqual([]);
    },
  );

  it.each([0, 1, MIN_BACKGROUND_DOCUMENTS - 1])(
    "recalls nothing on shared words alone from %i messages (cold start)",
    (count) => {
      const messages = Array.from({ length: count }, (_, index) => `Nachricht ${String(index)}`);
      const request = strict("Wie soll ich Tabellen zeigen?", {
        wordBackground: background(messages),
      });
      expect(included(request, records)).toEqual([]);
    },
  );

  it("recalls on shared words once the background holds enough messages", () => {
    const messages = Array.from(
      { length: MIN_BACKGROUND_DOCUMENTS },
      (_, index) => `Ich schreibe Nachricht ${String(index)}`,
    );
    const request = strict("Wie soll ich Tabellen zeigen?", {
      wordBackground: background(messages),
    });
    expect(included(request, records)).toEqual(["tables"]);
  });

  it("still recalls on the semantic match at a cold start", () => {
    const request = strict("Wie soll ich Tabellen zeigen?", {
      wordBackground: background([]),
      semanticById: new Map([[memoryId("tables"), 0.8]]),
    });
    expect(included(request, records)).toEqual(["tables"]);
  });

  it("treats a count that is not a whole number as a cold start", () => {
    const request = strict("Wie soll ich Tabellen zeigen?", {
      wordBackground: { documentCount: Number.NaN, documentsStating: () => 0 },
    });
    expect(included(request, records)).toEqual([]);
  });
});
