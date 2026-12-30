import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  WORD_RULE_ALLOWLIST,
  memoriaVivaSourceFiles,
  readsLanguage,
  wordRuleFindings,
  wordsReadBy,
} from "../lib/memoriaviva-word-list-guard.mjs";

// #4205 L5: MemoriaViva reads no language through word lists, regular expressions or per-language
// rules; only the allowlisted files may, each until the step named for it.

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("the MemoriaViva word-rule guard", () => {
  it("orders words and file paths by code unit regardless of the host locale", () => {
    expect(wordsReadBy('const words = ["über", "with", "you"];')).toEqual(["with", "you", "über"]);
    const files = memoriaVivaSourceFiles(repoRoot);
    expect(files.every((file, index) => index === 0 || files[index - 1] < file)).toBe(true);
  });

  it("finds no word rule outside the allowlist", () => {
    expect(wordRuleFindings(repoRoot)).toEqual([]);
  });

  it("reads the files it guards, the allowlisted ones among them", () => {
    const files = memoriaVivaSourceFiles(repoRoot);
    expect(files).toContain("packages/keiko-memory-retrieval/src/relevance.ts");
    expect(files).toContain("packages/keiko-server/src/memory-answer-use.ts");
    expect(files).toContain("packages/keiko-contracts/src/memory-text.ts");
    expect(files).toContain("packages/keiko-cli/src/memory.ts");
    expect(files).toContain("packages/keiko-ui/src/app/memoriaviva/components/MemoryList.tsx");
    expect(files).toContain("packages/keiko-ui/src/lib/memory-api.ts");
    for (const file of WORD_RULE_ALLOWLIST.keys()) {
      expect(files).toContain(file);
      expect(existsSync(join(repoRoot, file)), file).toBe(true);
    }
  });

  it("limits the temporary exceptions to the three removals in S7", () => {
    const temporary = [
      "packages/keiko-memory-capture/src/intent-explicit.ts",
      "packages/keiko-server/src/memory-target-resolver.ts",
      "packages/keiko-security/src/rule-override-request.ts",
    ];
    expect([...WORD_RULE_ALLOWLIST.keys()].sort()).toEqual(
      ["packages/keiko-memory-capture/src/secret-patterns.ts", ...temporary].sort(),
    );
    for (const file of temporary) expect(WORD_RULE_ALLOWLIST.get(file)).toContain("step 7");
  });

  // Positive control on the real tree: an allowlisted file is caught when the allowlist is ignored,
  // so an empty finding list is not the guard reading nothing.
  it("catches the explicit-intent words it allowlists", () => {
    const source = readFileSync(
      join(repoRoot, "packages/keiko-memory-capture/src/intent-explicit.ts"),
      "utf8",
    );
    expect(readsLanguage(source)).toBe(true);
  });

  // Hostile fixtures: every shape a word rule takes is caught, in any language.
  it.each([
    ["a German stopword set", 'const STOP = new Set(["der", "die", "das", "und"]);'],
    ["an English negation regex", "const NEG = /\\b(?:not|never|no)\\b/iu;"],
    ["a split word string", 'const WORDS = "the and with for".split(" ");'],
    ["a split template", "const WORDS = `\n  mir mich mein\n`.trim().split(/\\s+/u);"],
    ["a single-quoted list", "const WORDS = ['the', 'and'];"],
    ["a single-quoted split", "const WORDS = 'with the'.split(' ');"],
    ["a joined list", 'const WORDS = ["the"].concat(["and"]);'],
    ["chained lists", 'const words = ["the"].concat([]).concat(["and"] as const);'],
    ["a split string call", 'const words = "the ".concat("and").split(" ");'],
    ["a split concatenation", 'const WORDS = ("the " + "and").trim().split(" ");'],
    ["a map with numeric values", 'const MAP = new Map([["the", 1], ["and", 2]]);'],
    ["a typed map", "const MAP = new Map<string, string>([['the', 'a-1'], ['and', 'a-2']]);"],
    ["a French list", 'const FR = ["le", "la", "les", "et"];'],
    ["a Spanish regex", "const ES = /^(?:el|los|las)\\s/u;"],
    ["a list with an apostrophe", `const EN = ["don't", "the", "and"];`],
    [
      "a list of patterns with character classes",
      'const PAST = ["früher(?:e[nmrs]?)?", String.raw`vorher(?:ig\\p{L}*)?`, "before", "the"];',
    ],
  ])("catches %s", (_shape, source) => {
    expect(readsLanguage(source)).toBe(true);
  });

  it.each([
    ["a closed vocabulary", 'const KINDS = ["new", "same", "update", "contradiction"];'],
    ["kebab-case reasons", 'const R = ["not-found", "evidence-not-verbatim", "for-review"];'],
    ["an error message", 'throw new Error("the vault could not open, and this was not retried");'],
    ["a prompt stored in a map", 'const prompts = new Map([["summary", "the and"]]);'],
    ["a string method in a prompt", 'const prompt = "the ".concat("and");'],
    ["a joined prompt", 'const PROMPT = "the " + "and";'],
    ["a quoted example", `const EXAMPLE = "const STOP = ['the', 'and'];";`],
    ["a prompt", "const PROMPT = `Return the facts for this message and the known facts.`;"],
    ["a commented list", '// const STOP = new Set(["der", "die", "das"]);\nconst x = 1;'],
    ["a structural regex", "const SPACE = /\\s+/u; const WORD = /[\\p{L}\\p{N}]+/gu;"],
  ])("leaves %s alone", (_shape, source) => {
    expect(wordsReadBy(source).length).toBeLessThan(2);
  });
});
