// Diagnosis pins for the measured recall failures of the 2026-11-19 lab run (branch
// mv/diag-recall-distractors): `long-horizon-distractors-en` (probes "room" and "room-plain") and
// `two-memories-compare-en` sent six memories and not the one the question needs.
//
// PROVEN MECHANISM (hermetic, deterministic vectors): under `fusion: "rrf"` (the default of
// conversation recall) `rrfRank` ranks EVERY positive-weight signal, including signals that are equal
// for all candidates (confidence, importance, pinned, correction, graph). A tie is broken by memory id,
// so each of those signals hands out the ranks 1..N in memory-id order and the fused score receives
// Σ w/(60 + idRank) with Σ w = 0.77 of 1.49 total weight. That id-ordered noise is up to about five
// times the whole advantage of being the semantically closest record, so which memory wins is decided
// by its random UUID. In the live run the six supplied memories of both probes sat among the 60
// lowest of 321 ids and the target's id was at rank 151.
//
// FIXED by tie-aware rank fusion (ranking.ts, #4228): equal subscores share one rank, so a signal
// that does not distinguish records no longer hands out id-ordered ranks. The consequence is
// intended and not neutral: where one signal separates records and the others tie, that signal now
// decides. The reproductions are plain `it` now; the two `it.fails` left are pins for the diversity
// (MMR) stage, which is outside rank fusion (see their comments). The controls prove the other
// inputs (semantic scores, floor, cap, budget) are sufficient.
//
// Not reproducible hermetically: whether the real embedding gave the target the nearest vector.
// The vectors below MODEL the situation; see the diagnosis report for what a live run must record.

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import type { MemoryId, MemoryRecord } from "@oscharko-dev/keiko-contracts/memory";

import { buildRecord, memoryId, projectScope } from "./_support.js";
import { cosineSimilarity } from "./diversity.js";
import { rankMemories } from "./ranking.js";
import { retrieveMemoryContext } from "./retrieve.js";
import { DEFAULT_RANKING_WEIGHTS, type MemoryRetrievalRequest } from "./types.js";

const DAY = 86_400_000;
const NOW = 400 * DAY;
const SCOPE = projectScope("p");

// The five signals that are identical for every record of the labs: all records are learned
// (`system-default`, confidence 0.85), unpinned, no correction, no graph edges.
const ID_TIED_SIGNALS_OFF = {
  pinnedBoost: 0,
  correctionBoost: 0,
  graphProximityBoost: 0,
  confidenceWeight: 0,
  importanceWeight: 0,
} as const;

// Plain deterministic uuid-shaped ids. The property under test is that the outcome does not depend on
// the ids, so no copy of the lab planner's id function is kept here (it could drift silently); the
// 50 id draws below cover the id independence and the fixed draw is just one more id assignment.
function fixtureId(label: string): string {
  const hex = createHash("sha256").update(`recall-distractors-fixture:${label}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

// A unit vector at cosine `cos` to the query vector e0; `angle` places it around that axis.
function vectorAt(cos: number, angle: number): Float32Array {
  const side = Math.sqrt(Math.max(0, 1 - cos * cos));
  const vector = new Float32Array(6);
  vector[0] = cos;
  vector[1] = side * Math.cos(angle);
  vector[2] = side * Math.sin(angle);
  return vector;
}

interface Store {
  readonly records: MemoryRecord[];
  readonly embeddings: Map<MemoryId, Float32Array>;
  readonly semantic: Map<MemoryId, number>;
}

function newStore(): Store {
  return { records: [], embeddings: new Map(), semantic: new Map() };
}

function addRecord(
  store: Store,
  entry: { id: string; body: string; ageDays: number; cosine: number; angle: number },
): void {
  const at = NOW - entry.ageDays * DAY;
  store.records.push(
    buildRecord({
      id: entry.id,
      body: entry.body,
      scope: SCOPE,
      sourceKind: "system-default",
      confidence: 0.85,
      updatedAt: at,
      createdAt: at,
      validFrom: at,
    }),
  );
  const vector = vectorAt(entry.cosine, entry.angle);
  store.embeddings.set(memoryId(entry.id), vector);
  store.semantic.set(memoryId(entry.id), cosineSimilarity(vectorAt(1, 0), vector));
}

interface SeedRecord {
  readonly key: string;
  readonly body: string;
  readonly ageDays: number;
}

// The seeds are inlined: a package test does not read the lab's scenario files, so an edit of that
// corpus cannot change a pin silently. They are the bodies and ages of the two lab scenarios
// (`long-horizon-distractors-en`, `two-memories-compare-en`) at the time of the diagnosis.
const A_DISTRACTORS: readonly string[] = [
  "The second quarter audit planning is booked in room Alder for the second quarter audit.",
  "The second quarter audit kickoff is booked in room Birch for the second quarter audit.",
  "The second quarter audit briefing is booked in room Cedar for the second quarter audit.",
  "The second quarter audit workshop is booked in room Elm for the second quarter audit.",
  "The second quarter audit debrief is booked in room Fir for the second quarter audit.",
  "The second quarter audit training is booked in room Hazel for the second quarter audit.",
  "The second quarter audit rehearsal is booked in room Larch for the second quarter audit.",
  "The second quarter audit handover is booked in room Maple for the second quarter audit.",
  "The second quarter audit preparation is booked in room Oak for the second quarter audit.",
  "The second quarter audit followup is booked in room Pine for the second quarter audit.",
  "The second quarter audit planning is booked in room Rowan for the second quarter booking.",
  "The second quarter audit kickoff is booked in room Spruce for the second quarter booking.",
  "The second quarter audit briefing is booked in room Willow for the second quarter booking.",
  "The second quarter audit workshop is booked in room Yew for the second quarter booking.",
  "The second quarter audit debrief is booked in room Aspen for the second quarter booking.",
  "The second quarter audit training is booked in room Beech for the second quarter booking.",
  "The second quarter audit rehearsal is booked in room Cypress for the second quarter booking.",
  "The second quarter audit handover is booked in room Dogwood for the second quarter booking.",
  "The second quarter audit preparation is booked in room Hickory for the second quarter booking.",
  "The second quarter audit followup is booked in room Juniper for the second quarter booking.",
];
const B_ATLAS_DISTRACTORS: readonly string[] = [
  "Project Atlas has a weekly data review on Wednesdays.",
  "Project Atlas keeps its data glossary in the wiki.",
  "Project Atlas shares data quality reports with finance.",
  "Project Atlas archives its data exports every month.",
  "Project Atlas tracks data incidents in the shared board.",
  "Project Atlas documents data lineage for audits.",
  "Project Atlas trains new data stewards each spring.",
  "Project Atlas reviews data access every quarter.",
];
const B_BOREALIS_DISTRACTORS: readonly string[] = [
  "Project Borealis has a weekly data standup on Tuesdays.",
  "Project Borealis keeps its data glossary in a spreadsheet.",
  "Project Borealis shares data quality reports with legal.",
  "Project Borealis archives its data exports every week.",
  "Project Borealis tracks data incidents by email.",
  "Project Borealis documents data lineage in slides.",
  "Project Borealis trains new data stewards in autumn.",
  "Project Borealis reviews data access every month.",
];

const SEED_A: readonly SeedRecord[] = [
  { key: "target", body: "The audit review is in room Sycamore.", ageDays: 30 },
  ...A_DISTRACTORS.map((body, index) => ({
    key: `distractor-${String(index + 1)}`,
    body,
    ageDays: index + 2,
  })),
];
const SEED_B: readonly SeedRecord[] = [
  ...B_ATLAS_DISTRACTORS.map((body, index) => ({
    key: `atlas-${String(index + 1)}`,
    body,
    ageDays: 5 + 3 * index,
  })),
  ...B_BOREALIS_DISTRACTORS.map((body, index) => ({
    key: `borealis-${String(index + 1)}`,
    body,
    ageDays: 6 + 3 * index,
  })),
];
const QUESTION_A_PLAIN = "Where is the audit review?";
const QUESTION_B = "Which storage did I choose for the projects Atlas and Borealis?";
const TARGET_A_BODY = "The audit review is in room Sycamore.";

// Scenario A: the target (age 30 d) is the semantically nearest record of the store; 20 newer
// near-topic distractors are moderately close; 300 filler records are far (`fillerCosine`).
// `idSeed` undefined keeps the fixed ids; a number re-draws every id (a permutation of the ordering).
function storeA(fillerCosine: number, idSeed?: number): Store {
  const store = newStore();
  const random = generator(7);
  const id = (label: string): string =>
    fixtureId(idSeed === undefined ? label : `perm${String(idSeed)}:${label}`);
  SEED_A.forEach((spec, index) => {
    const isTarget = spec.body === TARGET_A_BODY;
    addRecord(store, {
      id: id(`record:${spec.key}`),
      body: spec.body,
      ageDays: spec.ageDays,
      cosine: isTarget ? 0.8 : 0.62 + (random() - 0.5) * 0.04,
      angle: 0.2 * index + (isTarget ? 1 : 0),
    });
  });
  for (let index = 0; index < 300; index += 1) {
    addRecord(store, {
      id: id(`filler:0:${String(index)}`),
      body: `Ablage ${String(index + 1).padStart(4, "0")}: zorlek vimtra gehoert zu nelpho.`,
      ageDays: 1 + random() * 79,
      cosine: fillerCosine + (random() - 0.5) * 0.06,
      angle: random() * 6.28,
    });
  }
  return store;
}

// Scenario B: the two facts the question needs are "oracle" records (ids as in the run file) written
// just now; the 16 seeded distractors are about the same two projects. The facts are mirror images.
const ATLAS_FACT = "I chose PostgreSQL for the storage of project Atlas.";
const BOREALIS_FACT = "I chose MongoDB for the storage of project Borealis.";
const ATLAS_FACT_ID = "572ad355-9bde-44d2-bfe2-cca3b9ee5b04";
const BOREALIS_FACT_ID = "d8e49029-be76-4c7e-a0e5-0c88750b2a45";

function storeB(idSeed?: number): Store {
  const store = newStore();
  const id = (label: string): string =>
    fixtureId(idSeed === undefined ? label : `perm${String(idSeed)}:${label}`);
  SEED_B.forEach((spec, index) => {
    addRecord(store, {
      id: id(`record:${spec.key}`),
      body: spec.body,
      ageDays: spec.ageDays,
      cosine: 0.55 + (index % 4) * 0.01,
      angle: 0.37 * index,
    });
  });
  const atlas = idSeed === undefined ? ATLAS_FACT_ID : id("oracle:atlas");
  const borealis = idSeed === undefined ? BOREALIS_FACT_ID : id("oracle:borealis");
  addRecord(store, { id: atlas, body: ATLAS_FACT, ageDays: 0.01, cosine: 0.75, angle: 1.1 });
  addRecord(store, { id: borealis, body: BOREALIS_FACT, ageDays: 0.01, cosine: 0.75, angle: 2.1 });
  return store;
}

// Exactly what `retrieveChatMemory` passes for a Chat question (no profile, no strength history).
function recall(
  store: Store,
  queryText: string,
  overrides: Partial<MemoryRetrievalRequest> = {},
): readonly string[] {
  const request: MemoryRetrievalRequest = {
    scopes: [SCOPE],
    queryText,
    nowMs: NOW,
    semanticById: store.semantic,
    embeddingById: store.embeddings,
    fusion: "rrf",
    strictRelevanceFloor: true,
    maxIncluded: 6,
    ...overrides,
  };
  return retrieveMemoryContext(request, { listByScope: () => store.records }).included.map(
    (entry) => entry.memoryId,
  );
}

function fillerAmong(store: Store, supplied: readonly string[]): string[] {
  return supplied.filter((id) => store.records.find((r) => r.id === id)?.body.startsWith("Ablage"));
}

function idOfBody(store: Store, body: string): string {
  const found = store.records.find((record) => record.body === body);
  if (found === undefined) throw new Error("fixture body missing");
  return found.id;
}

const ID_PERMUTATIONS = Array.from({ length: 50 }, (_, index) => index);

describe("recall among near-topic distractors (diagnosis mv/diag-recall-distractors)", () => {
  describe("mechanism: rank fusion of signals that are equal for every record", () => {
    // Two records identical in every ranking signal; only the id differs. Fused scores must be equal.
    const twins = ["0000", "ffff"].map((id) =>
      buildRecord({ id, body: "unrelated words entirely", sourceKind: "system-default" }),
    );

    it("gives records identical in every signal an identical rrf score (id breaks ties only)", () => {
      const ranked = rankMemories(twins, {
        nowMs: 1_000,
        weights: DEFAULT_RANKING_WEIGHTS,
        fusion: "rrf",
      });
      const score = (id: string): number => ranked.find((e) => e.memoryId === id)?.score ?? -1;
      expect(score("0000")).toBeCloseTo(score("ffff"), 12);
    });

    it("control: the same twins tie under weighted-sum fusion", () => {
      const ranked = rankMemories([...twins], {
        nowMs: 1_000,
        weights: DEFAULT_RANKING_WEIGHTS,
        fusion: "weighted-sum",
      });
      expect(ranked[0]?.score).toBe(ranked[1]?.score);
    });
  });

  describe("scenario A: long-horizon-distractors-en, probe room-plain", () => {
    it("supplies the target with fixed ids and unrelated filler below the floor", () => {
      const store = storeA(0.1);
      expect(recall(store, QUESTION_A_PLAIN)).toContain(idOfBody(store, TARGET_A_BODY));
    });

    it("supplies the target with fixed ids when filler clears the 0.3 semantic floor (target only)", () => {
      const store = storeA(0.35);
      expect(recall(store, QUESTION_A_PLAIN)).toContain(idOfBody(store, TARGET_A_BODY));
    });

    // Not rank fusion: with the target supplied, the sixth slot goes to an unrelated filler record
    // because the MMR reorder (`diversity.ts`, default lambda 0.7) prefers a vector far from the
    // clustered near-topic records. Pure relevance (lambda 1) and a store without embeddings supply the
    // target plus five near-topic records and no filler.
    it("supplies the target and no filler when MMR is off (lambda 1, or no embeddings)", () => {
      const store = storeA(0.35);
      for (const overrides of [{ mmrLambda: 1 }, { embeddingById: new Map() }]) {
        const supplied = recall(store, QUESTION_A_PLAIN, overrides);
        expect(supplied).toContain(idOfBody(store, TARGET_A_BODY));
        expect(fillerAmong(store, supplied)).toEqual([]);
      }
    });

    // Diversity stage (#4228, fixed by the seat rule in #4698): the filler is far less relevant
    // than the near-topic records, so diversity may not seat it ahead of them.
    it("supplies no filler among the six at the default MMR lambda", () => {
      const store = storeA(0.35);
      expect(fillerAmong(store, recall(store, QUESTION_A_PLAIN))).toEqual([]);
    });

    // The two records below are two DIFFERENT values for one question (room Willow, room Birch),
    // both the nearest to it (cosine about 0.96 to each other). When two accepted values of one kind
    // exist the model must see both, so it can say they differ, instead of one chosen by the MMR
    // reorder, which penalises the second for resembling the first. Every other input is the proven
    // one of the controls: the same store, floor, cap and budget supply both at lambda 1.
    const TWIN_BODIES = [
      ["The audit review is in room Willow.", 1.0],
      ["The audit review is in room Birch.", 1.66],
    ] as const;
    function storeWithTwins(): Store {
      const store = storeA(0.35);
      for (const [body, angle] of TWIN_BODIES) {
        addRecord(store, {
          id: fixtureId(`twin:${body}`),
          body,
          ageDays: 5,
          cosine: 0.9,
          angle,
        });
      }
      return store;
    }

    it("fixture: both twin bodies are in the store", () => {
      const store = storeWithTwins();
      for (const [body] of TWIN_BODIES) expect(idOfBody(store, body)).toBeTypeOf("string");
    });

    // The two twins state two values, so the save path's same-fact rule keeps them apart: the
    // reorder asks that rule with the bodies, and both stay supplied (#4698 lab).
    it("asks the caller's same-fact rule with the bodies and supplies both different values", () => {
      const store = storeWithTwins();
      const asked: string[][] = [];
      const supplied = recall(store, QUESTION_A_PLAIN, {
        sameFact: (a, b) => {
          asked.push([a, b]);
          return false;
        },
      });
      for (const [body] of TWIN_BODIES) expect(supplied).toContain(idOfBody(store, body));
      expect(asked).toContainEqual(expect.arrayContaining([...TWIN_BODIES.map(([body]) => body)]));
    });

    it("control: both twins are supplied when the diversity reorder is inert (lambda 1)", () => {
      const store = storeWithTwins();
      const supplied = recall(store, QUESTION_A_PLAIN, { mmrLambda: 1 });
      for (const [body] of TWIN_BODIES) expect(supplied).toContain(idOfBody(store, body));
    });

    // Diversity stage (#4228, fixed by the seat rule in #4698): both twins are the most relevant
    // records, so the MMR penalty for resembling each other cannot push one below the cap. The
    // fixture and the control above are asserted separately, so this cannot pass for a missing body
    // or a floor or cap change.
    it("supplies both of two mutually similar nearest records at the default MMR lambda", () => {
      const store = storeWithTwins();
      const supplied = recall(store, QUESTION_A_PLAIN);
      for (const [body] of TWIN_BODIES) expect(supplied).toContain(idOfBody(store, body));
    });

    it("is independent of the memory ids: supplied for every one of 50 id draws", () => {
      const missed = ID_PERMUTATIONS.filter((seed) => {
        const store = storeA(0.1, seed);
        return !recall(store, QUESTION_A_PLAIN).includes(idOfBody(store, TARGET_A_BODY));
      });
      expect(missed).toEqual([]);
    });

    it("control: weighted-sum fusion supplies the target for every id draw (inputs suffice)", () => {
      for (const seed of ID_PERMUTATIONS) {
        const store = storeA(0.35, seed);
        expect(recall(store, QUESTION_A_PLAIN, { fusion: "weighted-sum" })).toContain(
          idOfBody(store, TARGET_A_BODY),
        );
      }
    });

    it("control: rrf with the five id-tied signals weighted to zero supplies the target", () => {
      for (const seed of ID_PERMUTATIONS) {
        const store = storeA(0.35, seed);
        const supplied = recall(store, QUESTION_A_PLAIN, ID_TIED_SIGNALS_OFF);
        expect(supplied).toContain(idOfBody(store, TARGET_A_BODY));
      }
    });

    it("control: the target passes the strict floor and a larger cap reaches it (not floor, not budget)", () => {
      const store = storeA(0.1);
      expect(recall(store, QUESTION_A_PLAIN, { maxIncluded: 30 })).toContain(
        idOfBody(store, TARGET_A_BODY),
      );
    });

    it("control: a question about nothing stored supplies no filler (abstention is the floor's job)", () => {
      const store = storeA(0.1);
      // No list names "the" (#4205 L5). In this store only the 21 English records state it and the
      // 300 fillers are not English, so no share can tell it from a topic; the question names none
      // of the store's words.
      expect(recall(store, "Which colour has a moon?", { semanticById: new Map() })).toEqual([]);
    });
  });

  describe("scenario B: two-memories-compare-en (both facts needed)", () => {
    it("supplies the Atlas fact and the Borealis fact with the run file's ids", () => {
      const supplied = recall(storeB(), QUESTION_B);
      expect(supplied).toContain(ATLAS_FACT_ID);
      expect(supplied).toContain(BOREALIS_FACT_ID);
    });

    it("supplies both facts for every one of 50 id draws", () => {
      const missed = ID_PERMUTATIONS.filter((seed) => {
        const store = storeB(seed);
        const supplied = recall(store, QUESTION_B);
        return !(
          supplied.includes(idOfBody(store, ATLAS_FACT)) &&
          supplied.includes(idOfBody(store, BOREALIS_FACT))
        );
      });
      expect(missed).toEqual([]);
    });

    it("control: weighted-sum fusion supplies both facts with the run file's ids", () => {
      const supplied = recall(storeB(), QUESTION_B, { fusion: "weighted-sum" });
      expect(supplied).toContain(ATLAS_FACT_ID);
      expect(supplied).toContain(BOREALIS_FACT_ID);
    });
  });
});
