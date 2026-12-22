import { statesSameFact } from "@oscharko-dev/keiko-memory-capture";
import { describe, expect, it } from "vitest";

import { retrievalRequestSignals } from "./memory-retrieval-signals.js";
import type { MemoryId } from "@oscharko-dev/keiko-contracts";

// #4698 lab: two values of one question lie at cosine 0.994 with the lab's embedding model. The one
// "same fact" rule keeps them two facts, on the save path and in recall alike.
describe("statesSameFact", () => {
  it.each([
    [
      "The batch window for project Atlas starts at 02:20",
      "The batch window for project Atlas starts at 02:50",
    ],
    ["I use tabs in Go and spaces in Python", "I use spaces in Go and tabs in Python"],
    ["Bevorzugt Tabellen", "Bevorzugt keine Tabellen"],
    ["Backups for Atlas run at 02:20.", "Backups for Atlas run daily at 02:50."],
    ["Atlas uses PostgreSQL.", "Atlas does not use PostgreSQL."],
    ["Team A owns the release.", "Team B owns the release."],
    // Uncertain is two facts: a reworded duplicate is kept twice rather than risk a lost value.
    ["the user prefers postgres", "postgres is the database the user works with"],
    // No word list decides that "the" carries nothing: an added word is a second statement.
    ["I write Atlas in Rust.", "I write the Atlas in Rust."],
  ])("keeps two different values apart: %s / %s", (a, b) => {
    expect(statesSameFact(a, b)).toBe(false);
  });

  it.each([
    ["Bevorzugt Tabellen", "Bevorzugt Tabellen."],
    ["the user prefers postgres", "The user prefers Postgres."],
  ])("calls a proven restatement one fact: %s / %s", (a, b) => {
    expect(statesSameFact(a, b)).toBe(true);
  });
});

describe("retrievalRequestSignals", () => {
  const embeddingById = new Map([["m-1" as MemoryId, Float32Array.from([1, 0])]]);

  it("hands the diversity vectors over only together with the one same-fact rule", () => {
    const fields = retrievalRequestSignals({ strengthById: new Map(), embeddingById });
    expect(fields.embeddingById).toBe(embeddingById);
    expect(fields.sameFact).toBe(statesSameFact);
  });

  it("passes neither without vectors, so a vault without embeddings ranks byte-identically", () => {
    expect(retrievalRequestSignals({ strengthById: new Map(), embeddingById: new Map() })).toEqual(
      {},
    );
  });
});
