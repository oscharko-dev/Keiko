// Exact terms of a question (identifiers, quoted phrases) in the searched scope: the bounded read
// keeps the passages that say most about the question, whatever their documents are called, and a
// term's rarity is counted over the whole scope.

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { KnowledgeCapsuleId, KnowledgeSourceId } from "@oscharko-dev/keiko-contracts";

import { checkProperty, type Random } from "../../../../tests/support/property-testing.js";
import { freshStore } from "../_support.js";
import type { KnowledgeStore } from "../store.js";
import { searchVectorsForScope, questionAdapter, seedPod, type PodDocument } from "./_support.js";
import {
  boundaryExactMatches,
  isRareExactTerm,
  MAX_SCAN_ROWS,
  readExactTermHolders,
  type ExactScanScope,
  type ExactTermHolder,
} from "./exact-lexical-scan.js";
import type { SearchOutcome } from "./scoped-vector-search.js";

let store: KnowledgeStore;
let cleanup: () => void;

beforeEach(() => {
  ({ store, cleanup } = freshStore());
});

afterEach(() => {
  cleanup();
});

async function search(
  pods: readonly string[],
  question: string,
  options: { readonly topK: number; readonly embeddings: "up" | "down" },
): Promise<SearchOutcome> {
  return searchVectorsForScope(
    store,
    questionAdapter(options.embeddings),
    { capsuleIds: pods as readonly KnowledgeCapsuleId[] },
    question,
    { topK: options.topK },
  );
}

function documentIds(outcome: SearchOutcome): readonly string[] {
  return outcome.references.map((reference) => String(reference.citation.documentId));
}

function scopeOf(...pods: readonly string[]): ExactScanScope {
  return {
    store,
    pods: pods.map((pod) => ({ capsuleId: pod as KnowledgeCapsuleId, sourceFilter: undefined })),
    chunkFilter: undefined,
  };
}

// The index stores a passage's own text first and its exact terms on the lines below.
function passageText(holder: ExactTermHolder): string {
  return holder.exactText.split("\n")[0] ?? "";
}

function numbered(count: number, text: (index: number) => string, prefix: string): PodDocument[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${String(i).padStart(4, "0")}`,
    text: text(i),
  }));
}

describe("the bounded exact-term read", () => {
  it("finds the passage that answers the question behind more holders than one read verifies", async () => {
    // Every other holder's document name sorts before the answer's.
    await seedPod(store, "pod-a", [
      ...numbered(MAX_SCAN_ROWS + 50, (i) => `ACME-7 memo ${String(i)}`, "doc-a"),
      { id: "doc-z", text: "ACME-7 Zentrion safety review of the brake assembly" },
    ]);

    const outcome = await search(["pod-a"], "ACME-7 Zentrion safety criticized", {
      topK: 3,
      embeddings: "down",
    });

    expect(documentIds(outcome)[0]).toBe("doc-z");
  });

  it("finds the answer in a pod whose holders share the read with another pod's", async () => {
    await seedPod(
      store,
      "pod-a",
      numbered(MAX_SCAN_ROWS + 50, (i) => `ACME-7 memo ${String(i)}`, "doc-a"),
    );
    await seedPod(store, "pod-b", [{ id: "doc-z", text: "ACME-7 Zentrion safety review" }]);

    const outcome = await search(["pod-a", "pod-b"], "ACME-7 Zentrion safety criticized", {
      topK: 3,
      embeddings: "down",
    });

    expect(documentIds(outcome)[0]).toBe("doc-z");
  });

  it("finds an identifier written in capital letters outside ASCII", async () => {
    await seedPod(store, "pod-a", [
      { id: "doc-other", text: "Prüfplan 13 für die Anlage" },
      { id: "doc-hit", text: "Freigabe ÜB-12/Ä liegt vor" },
    ]);

    expect(
      readExactTermHolders(scopeOf("pod-a"), ["üb-12/ä"], []).holders.map(passageText),
    ).toEqual(["Freigabe ÜB-12/Ä liegt vor"]);
  });

  it("finds a quoted phrase of symbols, with and without other words in the question", async () => {
    await seedPod(store, "pod-a", [
      { id: "doc-eq", text: "Use === for strict comparison" },
      { id: "doc-other", text: "Use == for loose comparison" },
    ]);

    for (const question of ['"==="', 'strict "===" operator']) {
      const outcome = await search(["pod-a"], question, { topK: 1, embeddings: "down" });
      expect(documentIds(outcome)).toEqual(["doc-eq"]);
    }
  });

  it("reads no pod, source or passage outside the searched scope", async () => {
    await seedPod(store, "pod-a", [{ id: "doc-a", text: "ACME-7 here" }]);
    await seedPod(store, "pod-b", [{ id: "doc-b", text: "ACME-7 there" }]);
    const texts = (scope: ExactScanScope): readonly string[] =>
      readExactTermHolders(scope, ["acme-7"], ['"acme"']).holders.map(passageText);
    const pod = (id: string, sources?: readonly string[]): ExactScanScope["pods"][number] => ({
      capsuleId: id as KnowledgeCapsuleId,
      sourceFilter: sources as readonly KnowledgeSourceId[] | undefined,
    });

    expect(texts(scopeOf("pod-a"))).toEqual(["ACME-7 here"]);
    expect(texts(scopeOf())).toEqual([]);
    expect(texts({ ...scopeOf("pod-a", "pod-b"), chunkFilter: [] })).toEqual([]);
    expect(
      texts({
        store,
        pods: [pod("pod-a", ["src-pod-a"]), pod("pod-b", [])],
        chunkFilter: undefined,
      }),
    ).toEqual(["ACME-7 here"]);
    // A source belongs to one pod: naming it for another pod reaches nothing.
    expect(texts({ store, pods: [pod("pod-a", ["src-pod-b"])], chunkFilter: undefined })).toEqual(
      [],
    );
  });

  it("finds every passage a full comparison of the scope finds", async () => {
    const PIECES = [
      "acme-7",
      "ACME-7",
      "acme 7",
      "xacme-7",
      "v2.1",
      "v2.10",
      "a.b--c",
      "ß/9",
      "Ω-3",
    ];
    const JOINTS = [" ", ". ", "-", "", "\n", " (", ")", ", ", "_", "“", "#", "日"];
    const generated = (random: Random): string =>
      Array.from(
        { length: random.integer(1, 5) },
        () => `${random.pick(PIECES)}${random.pick(JOINTS)}`,
      ).join("");
    const terms = ["acme-7", "v2.1", "a.b", "ß/9", "ω-3", "acme 7"];
    const texts: string[] = [];
    await checkProperty({
      name: "exact scan sample",
      generate: generated,
      runs: 200,
      property: (text) => {
        if (/[\p{L}\p{N}]/u.test(text)) texts.push(text);
      },
    });
    await seedPod(
      store,
      "pod-a",
      texts.map((text, i) => ({ id: `doc-${String(i)}`, text })),
    );
    // What the pod really stores: the chunker trims surrounding white space.
    const stored = store._internal.db
      .prepare("SELECT exact_text AS text FROM chunk_lexical_index")
      .all()
      .map((row) => String(row.text));

    for (const term of terms) {
      const expected = stored.filter((text) => boundaryExactMatches(text, [term]).length > 0);
      expect(expected.length).toBeGreaterThan(0);
      const found = readExactTermHolders(scopeOf("pod-a"), [term], []).holders.map(
        (row) => row.exactText,
      );
      expect([...found].sort()).toEqual([...expected].sort());
    }
  });
});

describe("rare exact terms", () => {
  it("counts a term over every pod of the scope, not per pod", async () => {
    const holders = (pod: string): PodDocument[] =>
      numbered(3, (i) => `FY26 plan ${String(i)}`, `doc-${pod}`);
    await seedPod(store, "pod-a", holders("a"));
    await seedPod(store, "pod-b", holders("b"));

    expect(isRareExactTerm(scopeOf("pod-a"), "fy26")).toBe(true);
    expect(isRareExactTerm(scopeOf("pod-a", "pod-b"), "fy26")).toBe(false);
    expect(isRareExactTerm(scopeOf("pod-a"), "fy27")).toBe(false);
  });

  it("counts only passages that hold the term on word boundaries", async () => {
    await seedPod(store, "pod-a", [
      { id: "doc-hit", text: "Release 1.2 is out" },
      ...numbered(8, (i) => `Release 1.2.${String(i)} is out`, "doc-near"),
    ]);

    expect(isRareExactTerm(scopeOf("pod-a"), "1.2")).toBe(true);
  });

  it("counts a quoted phrase of symbols like any other term", async () => {
    await seedPod(store, "pod-a", [
      { id: "doc-strict", text: "Compare with === here" },
      ...numbered(5, (i) => `Compare with !== here ${String(i)}`, "doc-other"),
    ]);

    expect(isRareExactTerm(scopeOf("pod-a"), "===")).toBe(true);
    expect(isRareExactTerm(scopeOf("pod-a"), "!==")).toBe(false);
  });

  it("does not call a term rare when the read ends before the answer is known", async () => {
    await seedPod(store, "pod-a", [
      ...numbered(MAX_SCAN_ROWS, (i) => `Release 1.2.${String(i)} is out`, "doc-near"),
      { id: "doc-z", text: "Release 1.2 is out" },
    ]);

    expect(isRareExactTerm(scopeOf("pod-a"), "1.2")).toBe(false);
  });

  it("lifts the dense answer past passages that share a term two pods write often", async () => {
    // Three holders in each pod: rare in either pod alone, common in the scope that is searched.
    const mentions = (pod: string): PodDocument[] =>
      Array.from({ length: 3 }, (_, i) => ({
        id: `doc-${pod}-${String(i)}`,
        text: `FY26 budget plan approval ${pod} ${String(i)}`,
        similarity: 0.9 - i / 100,
      }));
    await seedPod(store, "pod-a", [
      { id: "doc-answer", text: "The board signed off on spending.", similarity: 0.99 },
      ...mentions("a"),
    ]);
    await seedPod(store, "pod-b", mentions("b"));

    const outcome = await search(["pod-a", "pod-b"], "FY26 budget plan approval", {
      topK: 3,
      embeddings: "up",
    });

    expect(outcome.diagnostics.denseLeaderLiftCount).toBe(1);
    expect(documentIds(outcome)).toContain("doc-answer");
  });
});

describe("the coverage of a verified exact term", () => {
  it("counts an identifier the passage writes next to other symbols", async () => {
    await seedPod(store, "pod-a", [
      { id: "doc-hit", text: "v2.io--legacy" },
      { id: "doc-other", text: "nothing to see" },
    ]);

    const outcome = await search(["pod-a"], "v2.io missing", { topK: 2, embeddings: "down" });

    expect(documentIds(outcome)).toEqual(["doc-hit"]);
  });

  it("counts the short words of a quoted phrase", async () => {
    await seedPod(store, "pod-a", [
      { id: "doc-hit", text: "Use Go 5 here" },
      { id: "doc-other", text: "nothing to see" },
    ]);

    const outcome = await search(["pod-a"], '"go 5" zebra', { topK: 2, embeddings: "down" });

    expect(documentIds(outcome)).toEqual(["doc-hit"]);
  });

  it("answers a question that pastes a whole log of identifiers", async () => {
    await seedPod(store, "pod-a", [
      { id: "doc-hit", text: "ERR-17 means the disk is full" },
      { id: "doc-other", text: "nothing to see" },
    ]);
    const pasted = Array.from({ length: 1500 }, (_, i) => `ERR-${String(i)}`).join(" ");

    const outcome = await search(["pod-a"], pasted, { topK: 2, embeddings: "down" });

    expect(documentIds(outcome)).toEqual(["doc-hit"]);
  });
});
