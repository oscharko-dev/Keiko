import type { EvidenceAtom, RetrievalQuery } from "@oscharko-dev/keiko-contracts/connected-context";
import { describe, expect, it } from "vitest";
import { memFs } from "./_memfs.js";
import { lookupCodeIntelligenceAtoms } from "./codeIntelligence.js";
import { DEFAULT_SEARCH_LIMITS, searchText, type SearchScope } from "./repoSearch.js";

const ROOT = "/same-files";
const QUERY: RetrievalQuery = {
  kind: "natural-language",
  text: "",
  caseSensitive: false,
  maxResults: 100,
  emittedAtMs: 1,
};

function scope(scopeId: string): SearchScope {
  return {
    scopeId,
    relativePaths: [],
    workspace: {
      root: ROOT,
      selectedRoot: ROOT,
      name: "same-files",
      version: "1",
      languages: ["typescript"],
      sourceDirs: [],
      testDirs: [],
      testFramework: "unknown",
      ignoreLines: [],
    },
  };
}

const CHATS = Array.from({ length: 6 }, (_, chat) => `cs-${String(chat)}`);

function order(atoms: readonly EvidenceAtom[]): string {
  return JSON.stringify(
    atoms.map((atom) => [
      atom.scopePath,
      atom.lineRange,
      atom.provenance.tool,
      atom.edge?.target.symbol,
    ]),
  );
}

// The scope id carries the chat and the moment its folder was connected, and every passage id carries
// the scope id. Ordering equal scores by passage id therefore shuffled them in every new chat.
describe("order of equally scored passages", () => {
  it("is the same in every chat when semantic hits join the lexical ones", async () => {
    const files = { "one.txt": Array.from({ length: 40 }, () => "plain line").join("\n") };
    const orders = new Set<string>();
    for (const chat of CHATS) {
      const result = await searchText(
        scope(chat),
        { ...QUERY, text: "session renewal" },
        DEFAULT_SEARCH_LIMITS,
        {
          fs: memFs(ROOT, files),
          nowMs: () => 1,
          semanticSearchProvider: {
            name: "equal",
            search: () =>
              Promise.resolve(
                Array.from({ length: 8 }, (_, hit) => ({
                  scopePath: "one.txt",
                  line: hit * 5 + 1,
                  score: 1,
                })),
              ),
          },
        },
      );
      expect(result.atoms.length).toBeGreaterThan(1);
      orders.add(order(result.atoms));
    }
    expect(orders.size).toBe(1);
  });

  it("is the same in every chat for relations found in the code", () => {
    const callers = Array.from(
      { length: 8 },
      (_, index) => `export function caller${String(index)}(): number {\n  return renew();\n}`,
    );
    const files = {
      "lib.ts": "export function renew(): number {\n  return 1;\n}\n",
      "use.ts": `import { renew } from "./lib.js";\n${callers.join("\n")}\n`,
    };
    const orders = CHATS.map((chat) => {
      const atoms = lookupCodeIntelligenceAtoms(
        scope(chat),
        { ...QUERY, kind: "exact-symbol", text: "renew" },
        DEFAULT_SEARCH_LIMITS,
        memFs(ROOT, files),
        { disableCache: true, nowMs: () => 1 },
      );
      expect(atoms.length).toBeGreaterThan(1);
      return order(atoms);
    });
    expect(new Set(orders).size).toBe(1);
  });
});
