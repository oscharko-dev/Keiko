import { describe, expect, it } from "vitest";
import type { MemoryId } from "@oscharko-dev/keiko-contracts/memory";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";

import {
  assembleContextBlock,
  clipToTokenBudget,
  estimateTokens,
  isMemoryContextContinuationLine,
  renderMemoryContextEntry,
} from "./context.js";
import type { IncludedMemory } from "./types.js";
import { buildRecord, memoryId } from "./_support.js";

function included(id: string, score = 1): IncludedMemory {
  return {
    memoryId: memoryId(id),
    score,
    subscores: {
      relevance: 0,
      recency: 0,
      confidence: 0,
      pinned: 0,
      correction: 0,
      graph: 0,
      semantic: 0,
      strength: 0,
      importance: 0,
    },
    inclusionReason: `id ${id}`,
  };
}

describe("estimateTokens", () => {
  it("returns 0 for an empty string", () => {
    expect(estimateTokens("")).toBe(0);
  });

  it("returns ceil(wordCount * 1.3)", () => {
    expect(estimateTokens("one two three four five")).toBe(Math.ceil(5 * 1.3)); // 7
    expect(estimateTokens("a b c d e f g h i j")).toBe(Math.ceil(10 * 1.3)); // 13
  });

  it("ignores extra whitespace", () => {
    expect(estimateTokens("   one   two   ")).toBe(Math.ceil(2 * 1.3));
  });

  it("is deterministic", () => {
    const t = "the quick brown fox jumps over the lazy dog";
    expect(estimateTokens(t)).toBe(estimateTokens(t));
  });

  // A word count is a serviceable token proxy for prose and a catastrophic one for the inputs a
  // memory vault most often captures verbatim: a URL, a hash, a base64 blob or a line of minified
  // JSON is ONE whitespace-free "word" of arbitrary length. Charging it flat priced a 4096-char
  // run at 2 tokens against a real cost near 1024.
  it("charges a long whitespace-free run proportionally to its length", () => {
    const longRun = "x".repeat(4096);
    expect(estimateTokens(longRun)).toBeGreaterThan(500);
    // Same order of magnitude as a real tokenizer's ~bytes/4, not an exact match to one.
    expect(estimateTokens(longRun)).toBeLessThan(2048);
  });

  // Both sides of LONG_WORD_CHAR_THRESHOLD: at exactly the threshold a word is still ordinary, one
  // character past it the run is charged by length.
  it("charges a word at the long-run threshold as an ordinary word", () => {
    expect(estimateTokens("x".repeat(24))).toBe(Math.ceil(1 * 1.3));
    expect(estimateTokens(`${"x".repeat(24)} ${"y".repeat(24)}`)).toBe(Math.ceil(2 * 1.3));
  });

  it("charges a word one character past the threshold by length", () => {
    expect(estimateTokens("x".repeat(25))).toBe(Math.ceil(25 / 4));
  });

  it("prices a long run higher than the same character count split into prose words", () => {
    const chars = 400;
    const longRun = "x".repeat(chars);
    const prose = Array.from({ length: chars / 8 }, () => "xxxxxxx").join(" ");
    expect(estimateTokens(longRun)).toBeGreaterThan(estimateTokens(prose));
  });
});

describe("clipToTokenBudget", () => {
  it("returns the body unchanged when it already fits", () => {
    const body = "alpha beta gamma delta";
    expect(clipToTokenBudget(body, 100)).toBe(body);
  });

  it("clips ordinary prose on a word boundary with an ellipsis", () => {
    const clipped = clipToTokenBudget("alpha beta gamma delta epsilon zeta eta theta", 4);
    expect(clipped).toBe("alpha beta gamma…");
    expect(estimateTokens(clipped)).toBeLessThanOrEqual(4);
  });

  it("returns an empty string for a non-positive budget", () => {
    expect(clipToTokenBudget("alpha beta", 0)).toBe("");
    expect(clipToTokenBudget("alpha beta", -1)).toBe("");
    expect(clipToTokenBudget("x".repeat(4096), -1)).toBe("");
  });

  // Every non-empty excerpt is at least one "word", so it costs TOKEN_PER_WORD_RATIO and rounds up
  // to 2 — a lone ellipsis included. Below that floor the only excerpt that honours the budget is
  // the empty one; the old word-count form returned a word regardless and cost double the budget.
  it("returns an empty string when no excerpt could fit the budget", () => {
    expect(clipToTokenBudget("alpha beta gamma", 1)).toBe("");
    expect(clipToTokenBudget("x".repeat(4096), 1)).toBe("");
  });

  it("never returns an excerpt costing more than the budget it was given", () => {
    const bodies = [
      "alpha beta gamma delta epsilon",
      "x".repeat(4096),
      "😀".repeat(2048),
      "one",
      // Words sitting exactly ON the threshold: appending the ellipsis lengthens the LAST kept
      // word to 25 characters, which re-prices it as a long run and can blow a budget the
      // un-suffixed excerpt fit comfortably.
      [24, 24, 24].map((n) => "x".repeat(n)).join(" "),
      `${"x".repeat(24)} ${"y".repeat(23)} ${"z".repeat(24)}`,
      `short ${"x".repeat(24)} tail`,
    ];
    for (const body of bodies) {
      for (let budget = 0; budget <= 40; budget += 1) {
        const clipped = clipToTokenBudget(body, budget);
        expect([body.slice(0, 8), budget, estimateTokens(clipped) <= budget]).toEqual([
          body.slice(0, 8),
          budget,
          true,
        ]);
      }
    }
  });

  // The mirror image of the estimator gap: the old word-budget comparison was against word COUNT,
  // so a single 4096-char "word" (1 <= 38) was returned whole no matter how small the budget.
  it("hard-truncates a single long run that alone exceeds the budget", () => {
    const longRun = "x".repeat(4096);
    const clipped = clipToTokenBudget(longRun, 50);
    expect(clipped.length).toBeLessThan(longRun.length);
    expect(estimateTokens(clipped)).toBeLessThanOrEqual(50);
    expect(clipped.endsWith("…")).toBe(true);
  });

  it("never splits a surrogate pair when hard-truncating", () => {
    const clipped = clipToTokenBudget("😀".repeat(2048), 20);
    expect(estimateTokens(clipped)).toBeLessThanOrEqual(20);
    expect(clipped).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
    expect(clipped).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
  });
});

describe("assembleContextBlock — empty / clean cases", () => {
  it("returns empty text and no entries when ranked is empty", () => {
    const result = assembleContextBlock([], [], { budgetTokens: 100, maxIncluded: 12 });
    expect(result.included).toEqual([]);
    expect(result.omitted).toEqual([]);
    expect(result.contextBlock.text).toBe("");
    expect(result.contextBlock.memories).toEqual([]);
    expect(result.budget.used).toBe(0);
  });

  // A later conversation asking why sees the reason the person gave for a decision (#4697).
  it("recalls a decision with the reason in its payload, and other memories by body alone", () => {
    const records = [
      {
        ...buildRecord({ id: "d", type: "decision", body: "Ich nehme Kork für den Boden" }),
        payload: {
          kind: "key-value" as const,
          entries: [
            { key: "decision", value: "Ich nehme Kork für den Boden" },
            { key: "reason", value: "Kork leiser ist" },
          ],
        },
      },
      buildRecord({ id: "p", type: "preference", body: "Ich mag Tabellen" }),
    ];
    const result = assembleContextBlock([included("d"), included("p")], records, {
      budgetTokens: 1000,
      maxIncluded: 12,
    });
    expect(result.contextBlock.memories.map((entry) => entry.bodyExcerpt)).toEqual([
      "Ich nehme Kork für den Boden (reason: Kork leiser ist)",
      "Ich mag Tabellen",
    ]);
    // #4698 review: the version names what the model reads, so a changed reason is a new version.
    expect(result.contextBlock.memories.map((entry) => entry.bodySha256)).toEqual([
      sha256Hex("Ich nehme Kork für den Boden (reason: Kork leiser ist)"),
      sha256Hex("Ich mag Tabellen"),
    ]);
  });

  it("uses ranked order and produces a header + bullet per included memory", () => {
    const records = [
      buildRecord({ id: "a", body: "alpha note" }),
      buildRecord({ id: "b", body: "beta note" }),
    ];
    const ranked = [included("a", 0.9), included("b", 0.7)];
    const result = assembleContextBlock(ranked, records, { budgetTokens: 1000, maxIncluded: 12 });
    expect(result.included.map((e) => e.memoryId)).toEqual([memoryId("a"), memoryId("b")]);
    expect(result.contextBlock.text).toMatch(/^# Relevant memories/);
    expect(result.contextBlock.text).toMatch(/alpha note/);
    expect(result.contextBlock.text).toMatch(/beta note/);
  });
});

describe("assembleContextBlock — caps and pressure", () => {
  // #2906 KEIKO-0697 — the count-cap branch (`included.length >= maxIncluded`) now reports
  // "max-included-exceeded" so operators can tell it apart from the genuine token-exhaustion
  // branch (which still reports "budget-exceeded" — see the "under heavy budget pressure"
  // test below). Isolate the count-cap branch by giving every candidate more than enough
  // budget to fit.
  it("omits ranked entries beyond maxIncluded with reason max-included-exceeded", () => {
    const ids = ["a", "b", "c", "d", "e"];
    const records = ids.map((id) => buildRecord({ id, body: `body ${id}` }));
    const ranked = ids.map((id) => included(id));
    const result = assembleContextBlock(ranked, records, { budgetTokens: 10_000, maxIncluded: 2 });
    expect(result.included).toHaveLength(2);
    expect(result.omitted).toHaveLength(3);
    expect(result.omitted.every((o) => o.reason === "max-included-exceeded")).toBe(true);
  });

  it("omits a ranked memory whose record is absent (out-of-scope)", () => {
    // 'ghost' is ranked but has no record in the supplied set — it must be omitted, not crash.
    const present = buildRecord({ id: "present", body: "hello world" });
    const ranked = [included("present"), included("ghost")];
    const result = assembleContextBlock(ranked, [present], { budgetTokens: 1000, maxIncluded: 12 });
    expect(result.included.map((e) => String(e.memoryId))).toEqual(["present"]);
    expect(result.omitted).toContainEqual({ memoryId: memoryId("ghost"), reason: "out-of-scope" });
  });

  it("under heavy budget pressure (100 candidates, tiny budget) omits most as budget-exceeded", () => {
    const records = Array.from({ length: 100 }, (_, i) =>
      buildRecord({ id: `m${String(i)}`, body: "alpha beta gamma delta epsilon zeta eta theta" }),
    );
    const ranked = records.map((r) => included(r.id, 1));
    const result = assembleContextBlock(ranked, records, { budgetTokens: 30, maxIncluded: 12 });
    expect(result.included.length).toBeLessThanOrEqual(12);
    expect(result.budget.used).toBeLessThanOrEqual(30);
    expect(result.omitted.length).toBeGreaterThan(60);
    expect(result.omitted.every((o) => o.reason === "budget-exceeded")).toBe(true);
  });

  it("body excerpt is clipped on a word boundary with an ellipsis when over per-entry budget", () => {
    const record = buildRecord({
      id: "long",
      body: "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi",
    });
    const ranked = [included("long")];
    // budget 16 tokens, maxIncluded 1 -> includes rendered header/reason overhead and still clips
    // the long body on a word boundary.
    const result = assembleContextBlock(ranked, [record], { budgetTokens: 16, maxIncluded: 1 });
    const entry = result.contextBlock.memories[0];
    expect(entry?.bodyExcerpt.endsWith("…")).toBe(true);
    // Excerpt strictly shorter than the original body.
    expect((entry?.bodyExcerpt.length ?? 0) < record.body.length).toBe(true);
  });

  it("budget.used never exceeds budget.tokens", () => {
    const records = Array.from({ length: 50 }, (_, i) =>
      buildRecord({ id: `m${String(i)}`, body: "alpha beta gamma" }),
    );
    const ranked = records.map((r) => included(r.id));
    const result = assembleContextBlock(ranked, records, { budgetTokens: 20, maxIncluded: 50 });
    expect(result.budget.used).toBeLessThanOrEqual(result.budget.tokens);
  });

  // The per-entry allowance used to be budget/maxIncluded — the CONFIGURED ceiling — so the common
  // case of fewer surviving candidates than slots pre-divided the budget among slots that would
  // never be filled, clipping the entries that did survive while most of the budget sat unused.
  it("gives a lone candidate the whole budget instead of a 1/maxIncluded share", () => {
    // 1200 ordinary words price at ~1560 tokens, comfortably past the 1500-token budget, so the
    // budget — not the body — is what bounds the excerpt.
    const body = Array.from({ length: 1200 }, (_, i) => `word${String(i)}`).join(" ");
    const record = buildRecord({ id: "long", body });
    const result = assembleContextBlock([included("long")], [record], {
      budgetTokens: 1500,
      maxIncluded: 12,
    });
    expect(result.included).toHaveLength(1);
    expect(result.budget.used).toBeGreaterThan(0.5 * result.budget.tokens);
    expect(result.budget.used).toBeLessThanOrEqual(result.budget.tokens);
    // The old ceiling-based divisor gave this entry floor(1500/12) = 125 tokens, ~96 words.
    expect(result.contextBlock.memories[0]?.bodyExcerpt).toContain("word900");
  });

  it("does not let a lone candidate overrun a budget it cannot fill", () => {
    const record = buildRecord({ id: "short", body: "alpha beta gamma" });
    const result = assembleContextBlock([included("short")], [record], {
      budgetTokens: 1500,
      maxIncluded: 12,
    });
    expect(result.contextBlock.memories[0]?.bodyExcerpt).toBe("alpha beta gamma");
    expect(result.budget.used).toBeLessThanOrEqual(result.budget.tokens);
  });

  it("still shares the budget fairly once candidates reach maxIncluded", () => {
    const ids = ["a", "b", "c", "d"];
    const body = Array.from({ length: 400 }, (_, i) => `word${String(i)}`).join(" ");
    const records = ids.map((id) => buildRecord({ id, body }));
    const result = assembleContextBlock(
      ids.map((id) => included(id)),
      records,
      { budgetTokens: 1500, maxIncluded: 4 },
    );
    expect(result.included).toHaveLength(4);
    expect(result.budget.used).toBeLessThanOrEqual(result.budget.tokens);
    const excerptLengths = result.contextBlock.memories.map((e) => e.bodyExcerpt.length);
    // No entry monopolises the budget: each stays near its 1/4 share.
    expect(Math.max(...excerptLengths) - Math.min(...excerptLengths)).toBeLessThan(
      Math.max(...excerptLengths),
    );
  });

  it("charges the rendered header and inclusion reason against the budget", () => {
    const records = [
      buildRecord({ id: "a", body: "alpha beta gamma" }),
      buildRecord({ id: "b", body: "delta epsilon zeta" }),
    ];
    const ranked = records.map((r) => included(r.id));
    const result = assembleContextBlock(ranked, records, { budgetTokens: 18, maxIncluded: 2 });
    expect(result.budget.used).toBe(estimateTokens(result.contextBlock.text));
    expect(estimateTokens(result.contextBlock.text)).toBeLessThanOrEqual(result.budget.tokens);
  });
});

describe("earlier values in the assembled block (#4223)", () => {
  const records = [
    buildRecord({ id: "first", body: "current" }),
    buildRecord({
      id: "second",
      body: "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen",
    }),
  ];
  const ranked = records.map((record) => ({ ...included(record.id), inclusionReason: "match" }));
  const earlierValuesOf = (record: {
    readonly id: string;
  }): readonly {
    readonly memoryId: MemoryId;
    readonly body: string;
    readonly sourceSha256: string;
  }[] =>
    record.id === "first"
      ? [
          {
            memoryId: memoryId("first-before"),
            body: "one two three four",
            sourceSha256: sha256Hex("one two three four"),
          },
        ]
      : [];

  it("never shortens or drops an excerpt to make room for history, at any budget", () => {
    let withHistoryCount = 0;
    for (let budgetTokens = 4; budgetTokens <= 80; budgetTokens += 1) {
      const plain = assembleContextBlock(ranked, records, { budgetTokens, maxIncluded: 2 });
      const history = assembleContextBlock(ranked, records, {
        budgetTokens,
        maxIncluded: 2,
        earlierValuesOf,
      });
      expect(history.contextBlock.memories.map((entry) => entry.bodyExcerpt)).toEqual(
        plain.contextBlock.memories.map((entry) => entry.bodyExcerpt),
      );
      expect(history.budget.used).toBe(estimateTokens(history.contextBlock.text));
      expect(history.budget.used).toBeLessThanOrEqual(budgetTokens);
      if (history.contextBlock.memories[0]?.earlierValues !== undefined) withHistoryCount += 1;
    }
    // The sweep reaches budgets where history fits beside both complete excerpts.
    expect(withHistoryCount).toBeGreaterThan(0);
  });
});

describe("an earlier value longer than the room left (#4223)", () => {
  it("is clipped to the room instead of being dropped", () => {
    const record = buildRecord({ id: "now", body: "current" });
    const long = Array.from({ length: 30 }, (_, index) => `word${String(index)}`).join(" ");
    const result = assembleContextBlock(
      [{ ...included("now"), inclusionReason: "match" }],
      [record],
      {
        budgetTokens: 40,
        maxIncluded: 1,
        earlierValuesOf: () => [
          { memoryId: memoryId("now-before"), body: long, sourceSha256: sha256Hex(long) },
        ],
      },
    );
    const [entry] = result.contextBlock.memories;
    expect(entry?.bodyExcerpt).toBe("current");
    expect(entry?.earlierValues).toHaveLength(1);
    expect(long.startsWith((entry?.earlierValues?.[0] ?? "").replace(/…$/u, "").trimEnd())).toBe(
      true,
    );
    expect(result.budget.used).toBeLessThanOrEqual(40);
    // The rendered version names the whole records, never the clipped excerpts (#4698 review).
    expect(entry?.bodySha256).toBe(sha256Hex("current"));
    expect(entry?.earlierValueVersions).toEqual([
      { memoryId: "now-before", bodySha256: sha256Hex(long) },
    ]);
  });
});

describe("renderMemoryContextEntry", () => {
  it("indents every line after an entry's first, so a block splits into its entries (#4698)", () => {
    const rendered = renderMemoryContextEntry({
      inclusionReason: "relevant",
      bodyExcerpt: "Deploy steps:\n- build\r\n\n- test",
      earlierValues: ["Old steps:\n- build"],
    });
    const [first, ...rest] = rendered.split("\n");
    expect(first).toBe("- (relevant) Deploy steps:");
    expect(rest).toHaveLength(5);
    expect(rest.every((line) => isMemoryContextContinuationLine(line))).toBe(true);
    expect(isMemoryContextContinuationLine("- (relevant) Another memory")).toBe(false);
  });
});
