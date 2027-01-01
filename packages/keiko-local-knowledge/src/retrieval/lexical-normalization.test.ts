import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  LEXICAL_ANALYZER_KEY,
  analyzeLexicalText,
  ftsPhrase,
  lexicalExactTerms,
  lexicalExactText,
  lexicalGroupCoverage,
  lexicalGroupWeight,
  lexicalIndexedText,
  lexicalQueryTermGroups,
  lexicalQueryTerms,
  lexicalTextTokens,
} from "./lexical-normalization.js";

describe("lexical analyzer", () => {
  it("exposes a stable analyzer key for reindex-relevant strategy keys", () => {
    expect(LEXICAL_ANALYZER_KEY).toBe("keiko-multilingual-bm25-analyzer-v2");
  });

  it("preserves German umlauts while allowing ae/oe/ue query variants", () => {
    const indexed = lexicalIndexedText("Überweisung für Verträge");
    expect(indexed).toContain("Überweisung");
    expect(indexed).toContain("überweisung");
    expect(indexed).toContain("verträge");
    expect(indexed).toContain("vertrag");
    expect(indexed).not.toContain("Uberweisung");

    const groups = lexicalQueryTermGroups(["Ueberweisung", "Vertraege"]);
    expect(groups[0]?.terms).toEqual(expect.arrayContaining(["ueberweisung", "überweisung"]));
    expect(groups[1]?.terms).toEqual(expect.arrayContaining(["vertraege", "verträge", "vertrag"]));
  });

  it("adds German singular/stem candidates for common inflections", () => {
    const terms = lexicalQueryTerms(["Rechnungen", "Zahlungen", "Kunden", "Verträge"]);
    expect(terms).toEqual(
      expect.arrayContaining(["rechnung", "zahlung", "kunde", "verträge", "vertrag"]),
    );

    const analyzed = analyzeLexicalText("Rechnungen Zahlungen Kunden Verträge");
    expect(analyzed.indexTerms).toEqual(
      expect.arrayContaining(["rechnung", "zahlung", "kunde", "vertrag"]),
    );
  });

  it("keeps ss and sharp-s originals while adding query-side variants", () => {
    const indexed = lexicalIndexedText("Straße Strasse");
    expect(indexed).toContain("straße");
    expect(indexed).toContain("strasse");

    expect(lexicalQueryTerms(["Strasse"])).toEqual(expect.arrayContaining(["strasse", "straße"]));
    expect(lexicalQueryTerms(["Straße"])).toEqual(expect.arrayContaining(["straße", "strasse"]));
  });

  it("extracts exact code, identifier, ticket, number, and path terms", () => {
    const text = "processPayment_v2 reads customer_id for TS_999 in src/foo.ts and build 42.";
    expect(lexicalExactTerms(text)).toEqual(
      expect.arrayContaining(["processpayment_v2", "customer_id", "ts_999", "src/foo.ts", "42"]),
    );
    const exact = lexicalExactText(text);
    expect(exact).toContain("processPayment_v2");
    expect(exact).toContain("processpayment_v2");
    expect(exact).toContain("src/foo.ts");
  });

  it("does not drop non-Latin scripts through Latin-only token rules", () => {
    const analyzed = analyzeLexicalText("契約書 支払い 고객번호");
    expect(lexicalTextTokens("契約書 支払い 고객번호")).toEqual(
      expect.arrayContaining(["契約書", "支払い", "고객번호"]),
    );
    expect(analyzed.indexTerms).toEqual(expect.arrayContaining(["契約書", "契約", "約書"]));
    expect(analyzed.indexTerms).toEqual(expect.arrayContaining(["支払い", "支払"]));
    expect(analyzed.indexTerms).toEqual(expect.arrayContaining(["고객번호", "고객"]));
  });

  // Regression for AUDIT-E1817-001: an unsegmented CJK/Kana/Hangul run has no whitespace to
  // bound `TOKEN_PATTERN`, so a pasted document (or hostile query) hands `multilingualSubtokens`
  // a single token thousands of characters long. Before the fix, every character and every
  // adjacent pair became its own alternative in the group, so the term-group size grew linearly
  // with the input and `ftsGroupQuery` OR-joined all of them into one unbounded FTS5 MATCH
  // string. The fix caps the characters considered for n-gram expansion, so the group stays
  // under a small, fixed ceiling regardless of input length.
  it("bounds term-group size for a multi-thousand-character unsegmented CJK token", () => {
    // Distinct Han code points (not a repeated character) so every single-character and
    // adjacent-pair alternative is unique — a repeated character would collapse through the
    // de-duplicating `Set` in `multilingualSubtokens` and mask the unbounded-expansion bug.
    const veryLongUnsegmentedToken = Array.from({ length: 5_000 }, (_, i) =>
      String.fromCodePoint(0x4e00 + (i % 20_000)),
    ).join("");
    const groups = lexicalQueryTermGroups([veryLongUnsegmentedToken]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.terms.length).toBeLessThan(200);
  });

  // Regression for typescript/javascript:S8786. The exact-term edge trimmer used to run
  // `/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu`: `[^\p{L}\p{N}]+$` is not left-anchored, so a global
  // search re-tried its greedy-run-then-backtrack at every offset inside a long punctuation run
  // that never reaches the true string end, which is quadratic in run length. A hostile single
  // "word" (no whitespace, so it survives as one token) with a long symbol run in the middle would
  // have taken seconds; the fixed code-point scan is linear and does not backtrack.
  it("trims exact-term edges for an adversarial punctuation run in linear time", () => {
    const adversarialToken = `a${"!".repeat(20_000)}a`;
    const start = Date.now();
    const terms = lexicalExactTerms(adversarialToken);
    const elapsedMs = Date.now() - start;
    expect(elapsedMs).toBeLessThan(1500);
    expect(terms).toEqual([]);
  });
});

describe("lexicalGroupCoverage", () => {
  // A dotted identifier is one index term, but the keyword index's tokenizer also splits the
  // passage text at the dot and matches either part (CodeRabbit on #4831).
  it("counts a question word the keyword index matched inside a dotted identifier", () => {
    const groups = lexicalQueryTermGroups(lexicalTextTokens("rollout zebra"));
    expect(lexicalGroupCoverage("Set rollout.config before deploying.", groups)).toBe(0.5);
    expect(lexicalGroupCoverage("Set rollout config before deploying.", groups)).toBe(0.5);
    expect(lexicalGroupCoverage("Nothing related here.", groups)).toBe(0);
  });

  // The index folds one code point at a time, JavaScript lower-cases by its own rules. Every letter
  // the index files under one term must count as one here too, whatever the script.
  it("treats every letter form as one that the keyword index files under one term", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`CREATE VIRTUAL TABLE letters USING fts5(t, tokenize="unicode61 remove_diacritics 0");
        CREATE VIRTUAL TABLE terms USING fts5vocab(letters, 'instance');`);
      const insert = db.prepare("INSERT INTO letters(rowid, t) VALUES (?, ?)");
      db.exec("BEGIN");
      for (let code = 0x41; code <= 0x1ffff; code += 1) {
        const letter = String.fromCodePoint(code);
        // Text is compared in its composed form, so only letters that are one are asked for.
        if (/\p{L}/u.test(letter) && letter.normalize("NFC") === letter) insert.run(code, letter);
      }
      db.exec("COMMIT");
      const filed = db.prepare("SELECT doc, term FROM terms").all();
      const apart = filed.flatMap(({ doc, term }) => {
        const letter = String.fromCodePoint(Number(doc));
        const covered = lexicalGroupCoverage(letter, [{ terms: [String(term).toLowerCase()] }]);
        return covered === 1 ? [] : [letter];
      });
      expect(filed.length).toBeGreaterThan(50_000);
      expect(apart).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("counts a unit written with the micro sign as the one written with a Greek mu", () => {
    expect(lexicalGroupCoverage("Toleranz 5 \u00b5m", [{ terms: ["\u03bcm"] }])).toBe(1);
    // Turkish dotless i is a letter of its own in the index and stays one here.
    expect(lexicalGroupCoverage("kız", [{ terms: ["kiz"] }])).toBe(0);
  });

  // CodeRabbit on #4831: the keyword index folds Greek final sigma, so `μαιοσ` matched `ΜΑΙΟΣ`
  // there while coverage compared `μαιοσ` with JavaScript's `μαιος` and counted nothing.
  it.each([
    ["ΜΑΙΟΣ network", "μαιοσ cost"],
    ["Straße 23", "Strasse Berlin"],
    ["Toleranz 5 µm", "μm tolerance"],
    ["rollout.config", "config missing"],
  ])("credits the groups FTS holds in %j for %j", (passage, question) => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(
        "CREATE VIRTUAL TABLE passages USING fts5(t, tokenize='unicode61 remove_diacritics 0')",
      );
      db.prepare("INSERT INTO passages(t) VALUES (?)").run(lexicalIndexedText(passage));
      const match = db.prepare("SELECT rowid FROM passages WHERE passages MATCH ?");
      const groups = lexicalQueryTermGroups(lexicalTextTokens(question));
      const held = groups.filter((group) => match.get(group.terms.map(ftsPhrase).join(" OR ")));
      expect(held.length).toBeGreaterThan(0);
      expect(held.length).toBeLessThan(groups.length);
      expect(lexicalGroupCoverage(passage, groups)).toBe(held.length / groups.length);
    } finally {
      db.close();
    }
  });

  it("counts a word the keyword index matched across Greek final sigma", () => {
    for (const spelling of ["μαιος", "μαιοσ", "ΜΑΙΟΣ"]) {
      const groups = lexicalQueryTermGroups(lexicalTextTokens(spelling));
      expect(lexicalGroupCoverage("Ο ΜΑΙΟΣ ήρθε.", groups)).toBe(1);
      expect(lexicalGroupCoverage("ο μαιοσ ήρθε", groups)).toBe(1);
    }
  });

  it("reports an impossible hit count once while keeping the bounded weight", () => {
    const evidence = { excessiveGroupCounts: 0 };
    const weight = lexicalGroupWeight(11, 10, evidence);
    expect(weight).toBe(lexicalGroupWeight(10, 10));
    expect(evidence.excessiveGroupCounts).toBe(1);
    lexicalGroupWeight(10, 10, evidence);
    lexicalGroupWeight(0, 0, evidence);
    expect(evidence.excessiveGroupCounts).toBe(1);
  });

  it("weighs a group by how few passages of the scope hold it", () => {
    const rows = 1000;
    expect(lexicalGroupWeight(1, rows)).toBeGreaterThan(lexicalGroupWeight(10, rows));
    expect(lexicalGroupWeight(10, rows)).toBeGreaterThan(lexicalGroupWeight(rows, rows));
    // A word no passage holds weighs like one only a single passage holds.
    expect(lexicalGroupWeight(0, rows)).toBe(lexicalGroupWeight(1, rows));
    expect(lexicalGroupWeight(rows, rows)).toBeGreaterThan(0);
    // Out-of-range counts are clamped, never negative or NaN.
    expect(lexicalGroupWeight(rows + 5, rows)).toBe(lexicalGroupWeight(rows, rows));
    expect(lexicalGroupWeight(-3, rows)).toBe(lexicalGroupWeight(1, rows));
    expect(Number.isFinite(lexicalGroupWeight(0, 0))).toBe(true);
    for (let held = 1; held < rows; held += 37) {
      expect(lexicalGroupWeight(held, rows)).toBeGreaterThan(lexicalGroupWeight(held + 1, rows));
    }
  });

  it.each([
    [4, 2],
    [81, 20],
  ])("keeps repeated topical groups below a unique identifier in %i passages", (rows, copies) => {
    const topics = ["release", "checklist", "deployment", "review", "approval"];
    const groups = lexicalQueryTermGroups([...topics, "QX7731"]);
    const weights = {
      groups: [...topics.map(() => lexicalGroupWeight(copies, rows)), lexicalGroupWeight(1, rows)],
      identifying: lexicalGroupWeight(1, rows),
      absent: 0,
      jointWeight: (): number => lexicalGroupWeight(copies, rows),
    };
    const target = lexicalGroupCoverage("QX7731", groups, weights);
    expect(target).toBe(1);
    const repeated = lexicalGroupCoverage(topics.join(" "), groups, weights);
    expect(repeated).toBeLessThan(target);
    expect(
      lexicalGroupCoverage(topics.join(" "), groups, {
        ...weights,
        jointWeight: (): undefined => undefined,
      }),
    ).toBe(repeated);
    expect(
      lexicalGroupCoverage(topics.join(" "), groups, {
        ...weights,
        jointWeight: (): number => lexicalGroupWeight(1, rows),
      }),
    ).toBe(1);
  });

  it("lets a rare identifier carry most of a question's coverage", () => {
    const groups = lexicalQueryTermGroups(["release", "checklist", "QX7731"]);
    const weights = {
      groups: [
        lexicalGroupWeight(900, 1000),
        lexicalGroupWeight(800, 1000),
        lexicalGroupWeight(1, 1000),
      ],
      identifying: lexicalGroupWeight(1, 1000),
      absent: 0,
    };
    // The identifier singles its passage out of the scope: complete keyword evidence.
    expect(lexicalGroupCoverage("QX7731 signed off", groups, weights)).toBe(1);
    // Common words keep their share of the question: specificity never lowers coverage.
    expect(lexicalGroupCoverage("release checklist only", groups, weights)).toBeCloseTo(2 / 3);
    expect(lexicalGroupCoverage("QX7731 signed off", groups)).toBeCloseTo(1 / 3);
    const none = { groups: [0, 0, 0], identifying: 0, absent: 0 };
    expect(lexicalGroupCoverage("anything", groups, none)).toBe(0);
    expect(lexicalGroupCoverage("QX7731 signed off", groups, none)).toBeCloseTo(1 / 3);
  });

  // #4831 measurement: the long question around an identifier must not dilute it.
  it("keeps an identifier complete inside a long question of moderately common words", () => {
    const words = ["which", "release", "checklist", "deployment", "review", "approval", "QX7731"];
    const groups = lexicalQueryTermGroups(words);
    const rows = 5000;
    const weights = {
      groups: groups.map((group) =>
        group.terms.includes("qx7731")
          ? lexicalGroupWeight(1, rows)
          : lexicalGroupWeight(1200, rows),
      ),
      identifying: lexicalGroupWeight(1, rows),
      absent: 0,
    };
    expect(lexicalGroupCoverage("QX7731 signed off by finance", groups, weights)).toBe(1);
    // One shared common word of the question stays a small part of it.
    expect(lexicalGroupCoverage("a release note", groups, weights)).toBeLessThan(0.3);
    // Moderately rare words that together single a passage out reach the same bar.
    const rare = {
      groups: groups.map(() => lexicalGroupWeight(250, rows)),
      identifying: lexicalGroupWeight(1, rows),
      absent: 0,
    };
    expect(lexicalGroupCoverage("release checklist deployment review", groups, rare)).toBe(1);
    expect(lexicalGroupCoverage("release", groups, rare)).toBeLessThan(0.5);
    // Words of the question that no passage holds are a part of it no passage explains.
    const unlike = {
      groups: groups.map(() => lexicalGroupWeight(1, rows)),
      identifying: lexicalGroupWeight(1, rows),
      absent: lexicalGroupWeight(1, rows) * (groups.length - 1),
    };
    expect(lexicalGroupCoverage("QX7731 signed off", groups, unlike)).toBeCloseTo(
      1 / groups.length,
    );
  });
});
